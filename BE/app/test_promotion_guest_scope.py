from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from copy import deepcopy
from datetime import date, timedelta
import json
from threading import Event
from unittest.mock import patch
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, connections, transaction
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase, TransactionTestCase, skipUnlessDBFeature
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from app.models import Booking, BookingQuote, Hotel, Promotion, RoomAvailability, RoomHold
from app.services.booking_service import BookingService
from app.services.errors import BookingError
from app.tests import booking_request, fixtures


NEW_GUEST_MESSAGE = 'Mã khuyến mãi này chỉ dành cho khách mới chưa có đơn hoàn tất tại khách sạn này.'
RETURNING_GUEST_MESSAGE = 'Mã khuyến mãi này chỉ dành cho khách quay lại đã có đơn hoàn tất tại khách sạn này.'


class PromotionGuestScopeManagementTests(TestCase):
    def setUp(self):
        self.user, _, self.vendor, self.hotel, _, _, _ = fixtures()
        self.client.force_login(self.vendor)
        today = timezone.localdate().isoformat()
        self.payload = {'code': 'AUDIENCE', 'name': 'Ưu đãi theo khách', 'discount_type': 'percentage',
                        'discount_value': 20, 'start_date': today, 'end_date': today}
        self.promotion = Promotion.objects.create(hotel=self.hotel, **self.payload,
            usage_count=7, usage_limit=20, per_user_limit=3, guest_scope=Promotion.GUEST_NEW)
        self.collection = '/api/vendor/promotions/'
        self.path = f'{self.collection}{self.promotion.pk}/'

    def edit(self, fields, client=None, **headers):
        return (client or self.client).patch(self.path, json.dumps(fields), content_type='application/json', **headers)

    def test_omitted_post_defaults_all_and_all_enum_values_can_be_created_and_edited(self):
        choices = [None, Promotion.GUEST_ALL, Promotion.GUEST_NEW, Promotion.GUEST_RETURNING]
        for index, scope in enumerate(choices):
            fields = {} if scope is None else {'guest_scope': scope}
            response = self.client.post(self.collection, json.dumps({**self.payload, 'code': f'AUDIENCE{index}', **fields}),
                                        content_type='application/json')
            self.assertEqual(response.status_code, 200)
            self.assertEqual(Promotion.objects.get(pk=response.json()['id']).guest_scope, scope or Promotion.GUEST_ALL)
        for scope, _ in Promotion.GUEST_SCOPE_CHOICES:
            response = self.edit({'guest_scope': scope})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['promotion']['guest_scope'], scope)
            self.assertEqual(Promotion.objects.get(pk=self.promotion.pk).guest_scope, scope)

    def test_patch_omission_preserves_scope_counters_and_conditions_and_listing_serializes_it(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        response = self.edit({'name': 'Tên mới'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), {**before, 'name': 'Tên mới'})
        self.assertEqual(response.json()['promotion']['guest_scope'], Promotion.GUEST_NEW)
        listed = self.client.get(self.collection).json()['promotions'][0]
        self.assertEqual(listed, response.json()['promotion'])
        response = self.edit({'guest_scope': Promotion.GUEST_ALL})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk),
                         {**before, 'name': 'Tên mới', 'guest_scope': Promotion.GUEST_ALL})

    def test_invalid_types_null_and_unknown_enums_reject_post_and_patch_without_partial_writes(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        for value in [None, True, False, 0, 1, 1.0, '', 'new', 'ALL', ' new_guests ', [], {}, ['all']]:
            with self.subTest(value=value):
                response = self.edit({'name': 'Không được lưu', 'guest_scope': value})
                self.assertEqual(response.status_code, 400)
                self.assertIn('guest_scope', response.json()['fields'])
                self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
                response = self.client.post(self.collection, json.dumps({**self.payload, 'code': 'INVALID',
                    'guest_scope': value}), content_type='application/json')
                self.assertEqual(response.status_code, 400)
                self.assertIn('guest_scope', response.json()['fields'])
                self.assertEqual(Promotion.objects.count(), 1)

    def test_guest_scope_writes_require_vendor_ownership_authentication_and_csrf(self):
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='audience-foreign', address='Huế')
        promotion = Promotion.objects.create(hotel=foreign, **self.payload)
        self.assertEqual(self.client.patch(f'{self.collection}{promotion.pk}/', json.dumps({'guest_scope': 'all'}),
            content_type='application/json').status_code, 404)
        customer = Client()
        customer.force_login(self.user)
        for client in [customer, Client()]:
            self.assertEqual(self.edit({'guest_scope': 'all'}, client=client).status_code, 403)
            self.assertEqual(client.post(self.collection, json.dumps(self.payload),
                content_type='application/json').status_code, 403)
        csrf = Client(enforce_csrf_checks=True)
        csrf.force_login(self.vendor)
        self.assertEqual(self.edit({'guest_scope': 'all'}, client=csrf).status_code, 403)
        self.assertEqual(csrf.post(self.collection, json.dumps({**self.payload, 'code': 'CSRF'}),
            content_type='application/json').status_code, 403)
        token = csrf.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.edit({'guest_scope': 'all'}, client=csrf, HTTP_X_CSRFTOKEN=token).status_code, 200)

    def test_database_constraint_rejects_null_empty_and_unknown_scopes(self):
        for scope in [None, '', 'unknown', 'NEW_GUESTS', ' new_guests ']:
            with self.subTest(scope=scope), self.assertRaises(IntegrityError), transaction.atomic():
                Promotion.objects.filter(pk=self.promotion.pk).update(guest_scope=scope)
        for scope, _ in Promotion.GUEST_SCOPE_CHOICES:
            Promotion.objects.filter(pk=self.promotion.pk).update(guest_scope=scope)
            self.assertEqual(Promotion.objects.get(pk=self.promotion.pk).guest_scope, scope)


class HoldPromotionGuestScopeTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, _, self.selection = fixtures()
        self.room.total_rooms = 4
        self.room.save(update_fields=['total_rooms'])
        RoomAvailability.objects.filter(room_type=self.room).update(total_rooms=4, available_rooms=4)
        self.service = BookingService()
        self.client.force_login(self.user)
        self.other_client = Client()
        self.other_client.force_login(self.other)
        self.vendor_client = Client()
        self.vendor_client.force_login(self.vendor)
        self.hold = self.new_hold(self.user)
        self.other_hold = self.new_hold(self.other)
        today = timezone.localdate()
        self.promotion = Promotion.objects.create(hotel=self.hotel, code='NEWGUEST', name='Khách mới',
            discount_type='percentage', discount_value=20, start_date=today, end_date=today,
            guest_scope=Promotion.GUEST_NEW)
        self.returning = Promotion.objects.create(hotel=self.hotel, code='RETURNING', name='Khách quay lại',
            discount_type='fixed', discount_value=50_000, start_date=today, end_date=today,
            guest_scope=Promotion.GUEST_RETURNING)

    def new_hold(self, user):
        quote = self.service.create_quote(self.selection, user)
        return self.service.create_room_hold({'quote_id': quote['quote_id']}, user)

    def apply(self, *, held=None, code='NEWGUEST', client=None):
        held = held or self.hold
        return (client or self.client).post(f'/api/holds/{held["hold_id"]}/promotion/', json.dumps({
            'quote_id': held['quote_id'], 'promotion_code': code,
        }), content_type='application/json')

    def history(self, **fields):
        values = {'user': self.user, 'hotel': self.hotel, 'booking_id': uuid4().hex, 'hotel_name': self.hotel.name,
                  'check_in': self.selection['check_in'], 'check_out': self.selection['check_out'],
                  'status': Booking.STATUS_COMPLETED, 'customer': {'email': 'guest@example.com'}, 'price': {}}
        return Booking.objects.create(**{**values, **fields})

    def state(self):
        return deepcopy({
            'quotes': list(BookingQuote.objects.order_by('pk').values()),
            'holds': list(RoomHold.objects.order_by('pk').values()),
            'bookings': list(Booking.objects.order_by('pk').values()),
            'stock': list(RoomAvailability.objects.order_by('pk').values()),
            'promotions': list(Promotion.objects.order_by('pk').values()),
        })

    def expect_ineligible(self, message, **kwargs):
        before = self.state()
        response = self.apply(**kwargs)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_not_eligible')
        self.assertEqual(response.json()['fields']['promotion_code'], message)
        self.assertEqual(self.state(), before)

    def test_new_guest_can_apply_new_scope_but_cannot_apply_returning_scope(self):
        self.expect_ineligible(RETURNING_GUEST_MESSAGE, code=self.returning.code)
        response = self.apply()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['price']['total'], 880_000)
        self.assertNotIn('guest_scope', response.json()['price']['promotion'])

    def test_completed_same_hotel_booking_marks_account_returning_even_without_a_quote_or_discount(self):
        history = self.history()
        self.assertIsNone(history.quote_id)
        self.expect_ineligible(NEW_GUEST_MESSAGE)
        response = self.apply(code=self.returning.code)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['price']['total'], 1_045_000)

    def test_noncompleted_statuses_never_qualify_as_returning(self):
        for status, _ in Booking.STATUS_CHOICES:
            if status != Booking.STATUS_COMPLETED:
                self.history(status=status)
        self.expect_ineligible(RETURNING_GUEST_MESSAGE, code=self.returning.code)
        self.assertEqual(self.apply().status_code, 200)

    def test_completed_history_is_scoped_to_account_and_hotel_and_never_matches_contact_email(self):
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='audience-history-foreign', address='Huế')
        self.history(hotel=foreign)
        self.history(user=self.other)
        self.history(user=None)
        self.other.email = self.user.email
        self.other.save(update_fields=['email'])
        self.expect_ineligible(RETURNING_GUEST_MESSAGE, code=self.returning.code)
        accepted = self.apply()
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(self.apply(held=self.other_hold, code=self.returning.code,
            client=self.other_client).status_code, 200)

    def test_changing_account_email_does_not_reset_completed_guest_history(self):
        self.history()
        self.user.email = 'new-address@example.com'
        self.user.username = 'new-address@example.com'
        self.user.save(update_fields=['email', 'username'])
        self.expect_ineligible(NEW_GUEST_MESSAGE)
        self.assertEqual(self.apply(code=self.returning.code).status_code, 200)

    def test_all_scope_accepts_both_audiences_without_querying_completed_history(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(guest_scope=Promotion.GUEST_ALL)
        self.history()
        for held, client in [(self.hold, self.client), (self.other_hold, self.other_client)]:
            with CaptureQueriesContext(connection) as captured:
                response = self.apply(held=held, client=client)
            self.assertEqual(response.status_code, 200)
            audience_queries = [query['sql'] for query in captured.captured_queries
                if 'FROM "app_booking"' in query['sql'] and '"status"' in query['sql']]
            self.assertFalse(audience_queries, audience_queries)

    def test_audience_rejection_precedes_both_global_and_account_capacity_errors(self):
        for promotion, status, message in [(self.promotion, Booking.STATUS_COMPLETED, NEW_GUEST_MESSAGE),
                                          (self.returning, Booking.STATUS_PENDING, RETURNING_GUEST_MESSAGE)]:
            self.history(status=status, price={'promotion': {'id': promotion.pk}})
            Promotion.objects.filter(pk=promotion.pk).update(usage_count=1, usage_limit=1, per_user_limit=1)
            self.expect_ineligible(message, code=promotion.code)
            Booking.objects.all().delete()

    def test_reapply_rechecks_completed_history_and_preserves_the_accepted_quote_when_it_fails(self):
        accepted = self.apply().json()
        previous = self.history(status=Booking.STATUS_CONFIRMED,
            check_in=(timezone.localdate() - timedelta(days=2)).isoformat(), check_out=timezone.localdate().isoformat())
        self.service.transition(previous.booking_id, self.vendor, Booking.STATUS_COMPLETED)
        self.expect_ineligible(NEW_GUEST_MESSAGE, held=accepted)
        saved = RoomHold.objects.get(hold_id=accepted['hold_id'])
        self.assertEqual(saved.quote.quote_id, accepted['quote_id'])
        self.assertEqual(saved.quote.price, accepted['price'])
        payload = booking_request(accepted)
        result = self.service.create_booking(payload, self.user)
        self.assertTrue(result.created)
        self.assertEqual(result.booking.price, accepted['price'])
        self.assertFalse(self.service.create_booking(payload, self.user).created)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 1)

    def test_vendor_audience_change_blocks_reapply_but_keeps_the_current_snapshot_bookable(self):
        accepted = self.apply().json()
        response = self.vendor_client.patch(f'/api/vendor/promotions/{self.promotion.pk}/',
            json.dumps({'guest_scope': Promotion.GUEST_RETURNING}), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        self.expect_ineligible(RETURNING_GUEST_MESSAGE, held=accepted)
        self.assertEqual(self.service.get_room_hold(accepted['hold_id'], self.user)['price'], accepted['price'])
        created = self.service.create_booking(booking_request(accepted), self.user)
        self.assertEqual(created.booking.price, accepted['price'])

    def test_failed_switch_keeps_current_discount_and_held_claim(self):
        accepted = self.apply().json()
        self.expect_ineligible(RETURNING_GUEST_MESSAGE, held=accepted, code=self.returning.code)
        self.assertEqual(RoomHold.objects.get(hold_id=accepted['hold_id']).quote.price, accepted['price'])

    def test_rehold_uses_the_issued_snapshot_after_completed_history_changes_and_keeps_its_expiry(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        self.history()
        reheld = self.service.create_room_hold({'quote_id': accepted['quote_id']}, self.user)
        self.assertEqual(reheld['price'], accepted['price'])
        self.assertEqual(reheld['expires_at'], accepted['expires_at'])
        self.expect_ineligible(NEW_GUEST_MESSAGE, held=reheld)
        result = self.service.create_booking(booking_request(reheld), self.user)
        self.assertEqual(result.booking.price, accepted['price'])

    def test_rehold_keeps_snapshot_after_vendor_changes_audience_but_still_checks_account_capacity(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=1)
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        Promotion.objects.filter(pk=self.promotion.pk).update(guest_scope=Promotion.GUEST_RETURNING)
        reheld = self.service.create_room_hold({'quote_id': accepted['quote_id']}, self.user)
        self.assertEqual(reheld['price'], accepted['price'])
        self.service.release_hold(reheld['hold_id'], self.user)
        self.history(status=Booking.STATUS_CANCELLED, price={'promotion': {'id': self.promotion.pk}})
        before = self.state()
        response = self.client.post('/api/holds/', json.dumps({'quote_id': accepted['quote_id']}),
            content_type='application/json')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_user_limit_reached')
        self.assertEqual(self.state(), before)

    def test_issued_audience_quote_cannot_be_reheld_after_expiry_or_by_another_account(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        before = self.state()
        response = self.other_client.post('/api/holds/', json.dumps({'quote_id': accepted['quote_id']}),
            content_type='application/json')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(self.state(), before)
        expires_at = BookingQuote.objects.get(quote_id=accepted['quote_id']).expires_at
        with patch('app.services.booking_service.timezone.now', return_value=expires_at + timedelta(seconds=1)):
            response = self.client.post('/api/holds/', json.dumps({'quote_id': accepted['quote_id']}),
                content_type='application/json')
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()['code'], 'quote_expired')
        self.assertEqual(self.state(), before)

    def test_clearing_a_code_does_not_require_its_audience_to_still_match(self):
        accepted = self.apply().json()
        self.history()
        response = self.apply(held=accepted, code='')
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.json()['price']['promotion'])
        self.assertEqual(response.json()['expires_at'], accepted['expires_at'])


class PromotionGuestScopeMigrationTests(TransactionTestCase):
    def test_existing_promotions_default_all_without_changing_conditions_or_booking_history(self):
        before = [('app', '0020_promotion_per_user_limits')]
        after = [('app', '0021_promotion_guest_scope')]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate(before)
            historical = executor.loader.project_state(before).apps
            hotel = historical.get_model('app', 'Hotel').objects.create(name='Khách sạn cũ', slug='legacy-audience', address='Huế')
            promotion = historical.get_model('app', 'Promotion').objects.create(hotel=hotel, code='LEGACY', name='Mã cũ',
                discount_type='fixed', discount_value=100_000, start_date=timezone.localdate(), end_date=timezone.localdate(),
                usage_count=9, usage_limit=15, per_user_limit=3, min_nights=3, min_subtotal=2_000_000,
                stay_start_date=date(2027, 1, 1), stay_end_date=date(2027, 2, 1))
            snapshot = {'total': 900_000, 'promotion': {'id': promotion.pk, 'code': 'LEGACY'}}
            booking = historical.get_model('app', 'Booking').objects.create(booking_id='legacy-audience-booking',
                hotel=hotel, hotel_name=hotel.name, check_in='2027-01-03', check_out='2027-01-06', price=snapshot,
                status=Booking.STATUS_COMPLETED)
            original = historical.get_model('app', 'Promotion').objects.values().get(pk=promotion.pk)
            executor = MigrationExecutor(connection)
            executor.migrate(after)
            migrated_apps = executor.loader.project_state(after).apps
            migrated = migrated_apps.get_model('app', 'Promotion').objects.values().get(pk=promotion.pk)
            self.assertEqual(migrated.pop('guest_scope'), Promotion.GUEST_ALL)
            self.assertEqual(migrated, original)
            saved = migrated_apps.get_model('app', 'Booking').objects.get(pk=booking.pk)
            self.assertEqual(saved.price, snapshot)
            self.assertEqual(saved.status, Booking.STATUS_COMPLETED)
        finally:
            MigrationExecutor(connection).migrate(latest)


class ConcurrentPromotionGuestScopeTests(TransactionTestCase):
    @skipUnlessDBFeature('has_select_for_update')
    def test_apply_waits_for_a_completion_and_reads_the_committed_guest_history_after_hotel_lock(self):
        user, _, vendor, hotel, _, _, selection = fixtures()
        service = BookingService()
        quote = service.create_quote(selection, user)
        held = service.create_room_hold({'quote_id': quote['quote_id']}, user)
        today = timezone.localdate()
        previous = Booking.objects.create(user=user, hotel=hotel, booking_id=uuid4().hex, hotel_name=hotel.name,
            check_in=(today - timedelta(days=2)).isoformat(), check_out=today.isoformat(), status=Booking.STATUS_CONFIRMED)
        promotion = Promotion.objects.create(hotel=hotel, code='NEWGUEST', name='Khách mới',
            discount_type='percentage', discount_value=20, start_date=today, end_date=today,
            guest_scope=Promotion.GUEST_NEW)
        completed, allow_commit, apply_started = Event(), Event(), Event()

        def complete():
            try:
                actor = get_user_model().objects.get(pk=vendor.pk)
                with transaction.atomic():
                    BookingService().transition(previous.booking_id, actor, Booking.STATUS_COMPLETED)
                    completed.set()
                    if not allow_commit.wait(timeout=15):
                        raise RuntimeError('Booking completion was not released.')
            finally:
                connections.close_all()

        def apply():
            try:
                current_user = get_user_model().objects.get(pk=user.pk)
                apply_started.set()
                BookingService().apply_hold_promotion(held['hold_id'], {
                    'quote_id': held['quote_id'], 'promotion_code': promotion.code,
                }, current_user)
                return 'accepted'
            except BookingError as error:
                return error.code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            completion = pool.submit(complete)
            try:
                self.assertTrue(completed.wait(timeout=15))
                application = pool.submit(apply)
                self.assertTrue(apply_started.wait(timeout=15))
                with self.assertRaises(FutureTimeoutError):
                    application.result(timeout=0.5)
            finally:
                allow_commit.set()
            completion.result(timeout=15)
            self.assertEqual(application.result(timeout=15), 'promotion_not_eligible')
        self.assertEqual(BookingQuote.objects.count(), 1)
        self.assertEqual(RoomHold.objects.get(hold_id=held['hold_id']).quote.quote_id, held['quote_id'])
        promotion.refresh_from_db()
        self.assertEqual(promotion.usage_count, 0)
