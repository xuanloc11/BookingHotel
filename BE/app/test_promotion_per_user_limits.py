from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import date, timedelta
import json
from threading import Barrier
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
from app.services.promotion_service import promotion_booking_counts, promotion_hold_counts
from app.tests import booking_request, fixtures


class PromotionPerUserManagementTests(TestCase):
    def setUp(self):
        self.user, _, self.vendor, self.hotel, _, _, _ = fixtures()
        self.client.force_login(self.vendor)
        today = timezone.localdate().isoformat()
        self.payload = {'code': 'ACCOUNT', 'name': 'Ưu đãi tài khoản', 'discount_type': 'percentage',
                        'discount_value': 20, 'start_date': today, 'end_date': today}
        self.promotion = Promotion.objects.create(hotel=self.hotel, **self.payload,
            usage_count=7, usage_limit=10, per_user_limit=2)
        self.collection = '/api/vendor/promotions/'
        self.path = f'{self.collection}{self.promotion.pk}/'

    def edit(self, fields, client=None, **headers):
        return (client or self.client).patch(self.path, json.dumps(fields), content_type='application/json', **headers)

    def test_defaults_boundaries_independent_limits_omission_and_null_clear(self):
        for index, fields in enumerate([{}, {'per_user_limit': None}, {'per_user_limit': 1},
                                       {'per_user_limit': 1_000_000, 'usage_limit': 1}]):
            response = self.client.post(self.collection, json.dumps({**self.payload, 'code': f'ACCOUNT{index}', **fields}),
                                        content_type='application/json')
            self.assertEqual(response.status_code, 200)
            self.assertEqual(Promotion.objects.get(pk=response.json()['id']).per_user_limit, fields.get('per_user_limit'))
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        response = self.edit({'name': 'Tên mới'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['promotion']['per_user_limit'], 2)
        self.assertEqual(self.edit({'per_user_limit': 1}).json()['promotion']['per_user_limit'], 1)
        cleared = self.edit({'per_user_limit': None})
        self.assertEqual(cleared.status_code, 200)
        self.assertIsNone(cleared.json()['promotion']['per_user_limit'])
        self.promotion.refresh_from_db()
        self.assertEqual((self.promotion.usage_count, self.promotion.usage_limit, self.promotion.created_at),
                         (7, 10, before['created_at']))
        rows = {row['id']: row for row in self.client.get(self.collection).json()['promotions']}
        self.assertIsNone(rows[self.promotion.pk]['per_user_limit'])
        self.assertEqual((rows[self.promotion.pk]['reserved_count'], rows[self.promotion.pk]['remaining_uses']), (0, 3))

    def test_invalid_json_types_and_ranges_reject_post_and_patch_atomically(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        for value in [0, -1, 1_000_001, True, False, 2.0, 2.5, '2', '', [], {}]:
            with self.subTest(value=value):
                response = self.edit({'name': 'Không được lưu', 'per_user_limit': value})
                self.assertEqual(response.status_code, 400)
                self.assertIn('per_user_limit', response.json()['fields'])
                self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
                response = self.client.post(self.collection, json.dumps({**self.payload, 'code': 'INVALID',
                    'per_user_limit': value}), content_type='application/json')
                self.assertEqual(response.status_code, 400)
                self.assertIn('per_user_limit', response.json()['fields'])
                self.assertEqual(Promotion.objects.count(), 1)

    def test_limit_changes_require_vendor_ownership_and_csrf(self):
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='per-user-foreign', address='Huế')
        promotion = Promotion.objects.create(hotel=foreign, **self.payload)
        self.assertEqual(self.client.patch(f'{self.collection}{promotion.pk}/', json.dumps({'per_user_limit': 1}),
            content_type='application/json').status_code, 404)
        customer = Client()
        customer.force_login(self.user)
        self.assertEqual(self.edit({'per_user_limit': 1}, client=customer).status_code, 403)
        self.assertEqual(self.edit({'per_user_limit': 1}, client=Client()).status_code, 403)
        csrf = Client(enforce_csrf_checks=True)
        csrf.force_login(self.vendor)
        self.assertEqual(self.edit({'per_user_limit': 1}, client=csrf).status_code, 403)
        token = csrf.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.edit({'per_user_limit': 1}, client=csrf, HTTP_X_CSRFTOKEN=token).status_code, 200)

    def test_database_constraint_guards_non_api_writes(self):
        for value in [0, -1, 1_000_001]:
            with self.subTest(value=value), self.assertRaises(IntegrityError), transaction.atomic():
                Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=value)
        for value in [None, 1, 1_000_000]:
            Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=value)
            self.assertEqual(Promotion.objects.get(pk=self.promotion.pk).per_user_limit, value)

    def test_listing_exposes_only_the_configuration_without_per_account_queries(self):
        for index in range(8):
            Promotion.objects.create(hotel=self.hotel, **{**self.payload, 'code': f'EXTRA{index}'}, per_user_limit=1)
        with CaptureQueriesContext(connection) as captured:
            response = self.client.get(self.collection)
        rows = response.json()['promotions']
        self.assertEqual(len(rows), 9)
        self.assertTrue(all('per_user_limit' in row for row in rows))
        hold_queries = [query['sql'] for query in captured.captured_queries if 'FROM "app_roomhold"' in query['sql']]
        booking_queries = [query['sql'] for query in captured.captured_queries if 'FROM "app_booking"' in query['sql']]
        self.assertEqual(len(hold_queries), 1, hold_queries)
        self.assertFalse(booking_queries, booking_queries)


class HoldPromotionPerUserTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, _, self.selection = fixtures()
        self.room.total_rooms = 6
        self.room.save(update_fields=['total_rooms'])
        RoomAvailability.objects.filter(room_type=self.room).update(total_rooms=6, available_rooms=6)
        self.service = BookingService()
        self.client.force_login(self.user)
        self.other_client = Client()
        self.other_client.force_login(self.other)
        self.vendor_client = Client()
        self.vendor_client.force_login(self.vendor)
        self.hold = self.new_hold(self.user)
        self.other_hold = self.new_hold(self.other)
        today = timezone.localdate()
        self.promotion = Promotion.objects.create(hotel=self.hotel, code='ACCOUNT', name='Mỗi tài khoản',
            discount_type='percentage', discount_value=20, start_date=today, end_date=today, per_user_limit=1)
        self.alternative = Promotion.objects.create(hotel=self.hotel, code='OTHER', name='Mã khác',
            discount_type='fixed', discount_value=50_000, start_date=today, end_date=today, per_user_limit=1)

    def new_hold(self, user):
        quote = self.service.create_quote(self.selection, user)
        return self.service.create_room_hold({'quote_id': quote['quote_id']}, user)

    def apply(self, *, held=None, code='ACCOUNT', client=None):
        held = held or self.hold
        return (client or self.client).post(f'/api/holds/{held["hold_id"]}/promotion/', json.dumps({
            'quote_id': held['quote_id'], 'promotion_code': code,
        }), content_type='application/json')

    def history(self, *, user=None, hotel=None, price=None, **fields):
        return Booking.objects.create(user=user or self.user, hotel=hotel or self.hotel,
            booking_id=uuid4().hex, hotel_name=self.hotel.name,
            check_in=self.selection['check_in'], check_out=self.selection['check_out'],
            customer={'email': 'guest@example.com'},
            price=price if price is not None else {'promotion': {'id': self.promotion.pk, 'code': self.promotion.code}},
            **fields)

    def state(self):
        return deepcopy({
            'quotes': list(BookingQuote.objects.order_by('pk').values()),
            'holds': list(RoomHold.objects.order_by('pk').values()),
            'bookings': list(Booking.objects.order_by('pk').values()),
            'stock': list(RoomAvailability.objects.order_by('pk').values()),
            'promotions': list(Promotion.objects.order_by('pk').values()),
        })

    def expect_limit(self, *, endpoint=None, payload=None, expected='promotion_user_limit_reached', **kwargs):
        before = self.state()
        response = (self.client.post(endpoint, json.dumps(payload), content_type='application/json')
                    if endpoint else self.apply(**kwargs))
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], expected)
        self.assertIn('promotion_code', response.json()['fields'])
        if expected == 'promotion_user_limit_reached':
            self.assertIn('Tài khoản', response.json()['fields']['promotion_code'])
        self.assertEqual(self.state(), before)

    def test_used_limit_blocks_same_account_but_another_account_with_same_contact_can_apply(self):
        accepted = self.apply().json()
        result = self.service.create_booking(booking_request(accepted), self.user)
        self.assertEqual(result.booking.price, accepted['price'])
        self.hold = self.new_hold(self.user)
        self.expect_limit()
        other = self.apply(held=self.other_hold, client=self.other_client)
        self.assertEqual(other.status_code, 200)
        other_booking = self.service.create_booking(booking_request(other.json()), self.other).booking
        self.assertEqual(other_booking.customer['email'], result.booking.customer['email'])
        self.assertNotEqual(other_booking.user_id, result.booking.user_id)

    def test_all_booking_statuses_count_and_email_changes_do_not_reset_usage(self):
        for status, _ in Booking.STATUS_CHOICES:
            self.history(status=status)
        self.assertEqual(promotion_booking_counts(self.hotel.pk, user_id=self.user.pk), {self.promotion.pk: 6})
        self.user.email = 'changed@example.com'
        self.user.username = 'changed@example.com'
        self.user.save(update_fields=['email', 'username'])
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=6)
        self.expect_limit()
        self.other.email = 'guest@example.com'
        self.other.save(update_fields=['email'])
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)

    def test_booking_price_counts_after_quote_changes_or_quote_link_is_removed(self):
        accepted = self.apply().json()
        booking = self.service.create_booking(booking_request(accepted), self.user).booking
        BookingQuote.objects.filter(pk=booking.quote_id).update(price={'promotion': {'id': self.alternative.pk}})
        self.assertEqual(promotion_booking_counts(self.hotel.pk, user_id=self.user.pk), {self.promotion.pk: 1})
        Booking.objects.filter(pk=booking.pk).update(quote=None)
        self.hold = self.new_hold(self.user)
        self.expect_limit()

    def test_malformed_ids_unrelated_accounts_hotels_and_promotion_ids_never_consume_account_uses(self):
        for value in [str(self.promotion.pk), float(self.promotion.pk), True, False, None, {}, [], 0, -1]:
            self.history(price={'promotion': {'id': value, 'code': self.promotion.code}})
        for price in [{}, {'promotion': None}, {'promotion': {'code': self.promotion.code}}, [], 'legacy']:
            self.history(price=price)
        self.history(price={'promotion': {'id': self.alternative.pk, 'code': self.promotion.code}})
        self.history(user=self.other)
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='per-user-history-foreign', address='Huế')
        self.history(hotel=foreign)
        self.assertEqual(promotion_booking_counts(self.hotel.pk, user_id=self.user.pk), {self.alternative.pk: 1})
        self.assertEqual(self.apply().status_code, 200)

    def test_adding_a_limit_counts_legacy_bookings_and_null_clearing_allows_new_claims(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=None)
        self.history(status=Booking.STATUS_CANCELLED)
        path = f'/api/vendor/promotions/{self.promotion.pk}/'
        response = self.vendor_client.patch(path, json.dumps({'per_user_limit': 1}), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        self.expect_limit()
        response = self.vendor_client.patch(path, json.dumps({'per_user_limit': None}), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.apply().status_code, 200)

    def test_reapply_and_transfer_preserve_one_active_claim_after_both_limits_are_lowered(self):
        self.history()
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=2, usage_count=1, usage_limit=2)
        accepted = self.apply().json()
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=1, usage_limit=1)
        reapplied = self.apply(held=accepted)
        self.assertEqual(reapplied.status_code, 200)
        self.assertEqual(reapplied.json()['expires_at'], accepted['expires_at'])
        transferred = self.service.create_room_hold({'quote_id': accepted['quote_id']}, self.user)
        self.assertEqual(transferred['price'], accepted['price'])
        self.assertEqual(promotion_hold_counts(self.hotel.pk, user_id=self.user.pk), {self.promotion.pk: 1})
        self.assertEqual(RoomHold.objects.filter(user=self.user, is_active=True).count(), 1)

    def test_reapplying_existing_claim_still_enforces_ordinary_eligibility(self):
        accepted = self.apply().json()
        Promotion.objects.filter(pk=self.promotion.pk).update(min_nights=3)
        self.expect_limit(held=accepted, expected='promotion_not_eligible')

    def test_releasing_clearing_switching_and_expiry_free_held_claims(self):
        for action in ['release', 'clear', 'switch', 'expiry']:
            with self.subTest(action=action):
                accepted = self.apply().json()
                if action == 'release':
                    self.service.release_hold(accepted['hold_id'], self.user)
                elif action in ['clear', 'switch']:
                    response = self.apply(held=accepted, code='' if action == 'clear' else self.alternative.code)
                    self.assertEqual(response.status_code, 200)
                else:
                    RoomHold.objects.filter(hold_id=accepted['hold_id']).update(expires_at=timezone.now() - timedelta(seconds=1))
                self.assertNotIn(self.promotion.pk, promotion_hold_counts(self.hotel.pk, user_id=self.user.pk))
                self.assertEqual(promotion_booking_counts(self.hotel.pk, user_id=self.user.pk), {})
                self.hold = self.new_hold(self.user)
        self.assertEqual(self.apply().status_code, 200)

    def test_release_does_not_refund_history_and_reholding_rejects_without_replacing_current_hold(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=2)
        old = self.apply().json()
        self.service.release_hold(old['hold_id'], self.user)
        self.history(status=Booking.STATUS_CANCELLED)
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=1)
        self.hold = self.new_hold(self.user)
        self.expect_limit(endpoint='/api/holds/', payload={'quote_id': old['quote_id']})
        self.expect_limit()

    def test_reholding_a_released_quote_reclaims_only_an_available_account_use(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        reheld = self.service.create_room_hold({'quote_id': accepted['quote_id']}, self.user)
        self.assertEqual(reheld['price'], accepted['price'])
        self.assertEqual(reheld['expires_at'], accepted['expires_at'])
        self.assertEqual(promotion_hold_counts(self.hotel.pk, user_id=self.user.pk), {self.promotion.pk: 1})

    def test_failed_switch_keeps_the_old_discount_and_claim_atomically(self):
        self.history()
        accepted = self.apply(code=self.alternative.code).json()
        self.expect_limit(held=accepted)
        self.assertEqual(RoomHold.objects.get(hold_id=accepted['hold_id']).quote.price, accepted['price'])
        self.assertEqual(promotion_hold_counts(self.hotel.pk, user_id=self.user.pk), {self.alternative.pk: 1})

    def test_global_exhaustion_takes_precedence_and_each_limit_can_independently_reject(self):
        self.history()
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_count=1, usage_limit=1)
        self.expect_limit(expected='promotion_exhausted')
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=2)
        self.expect_limit()
        Promotion.objects.filter(pk=self.promotion.pk).update(per_user_limit=1_000_000, usage_limit=1)
        self.expect_limit(expected='promotion_exhausted')

    def test_accepted_snapshot_books_after_lowering_pausing_or_deleting_and_replay_cancel_never_refund(self):
        for action in ['lower', 'pause', 'delete']:
            with self.subTest(action=action):
                promotion = Promotion.objects.create(hotel=self.hotel, code=f'ACCEPTED{action}', name='Đã giữ',
                    discount_type='percentage', discount_value=20, start_date=timezone.localdate(),
                    end_date=timezone.localdate(), per_user_limit=2)
                accepted = self.apply(code=promotion.code).json()
                self.history(price={'promotion': {'id': promotion.pk}})
                if action == 'delete':
                    promotion.delete()
                else:
                    Promotion.objects.filter(pk=promotion.pk).update(per_user_limit=1, is_active=action != 'pause')
                payload = booking_request(accepted, key=f'accepted-{action}')
                result = self.service.create_booking(payload, self.user)
                self.assertTrue(result.created)
                self.assertEqual(result.booking.price, accepted['price'])
                self.assertFalse(self.service.create_booking(payload, self.user).created)
                self.service.cancel_booking(result.booking.booking_id, self.user)
                promotion_id = accepted['price']['promotion']['id']
                self.assertEqual(promotion_booking_counts(self.hotel.pk, user_id=self.user.pk)[promotion_id], 2)
                if action != 'delete':
                    self.assertEqual(Promotion.objects.get(pk=promotion_id).usage_count, 1)
                self.hold = self.new_hold(self.user)

    def test_recreated_same_code_uses_new_id_without_inheriting_old_account_history(self):
        accepted = self.apply().json()
        self.service.create_booking(booking_request(accepted), self.user)
        old_id = self.promotion.pk
        self.promotion.delete()
        self.alternative.code = 'ACCOUNT'
        self.alternative.save(update_fields=['code'])
        self.hold = self.new_hold(self.user)
        reapplied = self.apply()
        self.assertEqual(reapplied.status_code, 200)
        self.assertNotEqual(reapplied.json()['price']['promotion']['id'], old_id)


class PromotionPerUserMigrationTests(TransactionTestCase):
    def test_migration_preserves_old_conditions_usage_dates_and_booking_snapshot_history(self):
        before = [('app', '0019_promotion_usage_limits')]
        after = [('app', '0020_promotion_per_user_limits')]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate(before)
            historical = executor.loader.project_state(before).apps
            hotel = historical.get_model('app', 'Hotel').objects.create(name='Khách sạn cũ', slug='legacy-user', address='Huế')
            promotion = historical.get_model('app', 'Promotion').objects.create(hotel=hotel, code='LEGACY', name='Mã cũ',
                discount_type='fixed', discount_value=100_000, start_date=timezone.localdate(), end_date=timezone.localdate(),
                usage_count=9, usage_limit=15, min_nights=3, min_subtotal=2_000_000,
                stay_start_date=date(2027, 1, 1), stay_end_date=date(2027, 2, 1))
            snapshot = {'total': 900_000, 'promotion': {'id': promotion.pk, 'code': 'LEGACY'}}
            booking = historical.get_model('app', 'Booking').objects.create(booking_id='legacy-account-booking',
                hotel=hotel, hotel_name=hotel.name, check_in='2027-01-03', check_out='2027-01-06', price=snapshot,
                status=Booking.STATUS_CANCELLED)
            original = historical.get_model('app', 'Promotion').objects.values().get(pk=promotion.pk)
            executor = MigrationExecutor(connection)
            executor.migrate(after)
            migrated_apps = executor.loader.project_state(after).apps
            migrated = migrated_apps.get_model('app', 'Promotion').objects.values().get(pk=promotion.pk)
            self.assertIsNone(migrated.pop('per_user_limit'))
            self.assertEqual(migrated, original)
            saved = migrated_apps.get_model('app', 'Booking').objects.get(pk=booking.pk)
            self.assertEqual(saved.price, snapshot)
            self.assertEqual(saved.status, Booking.STATUS_CANCELLED)
        finally:
            MigrationExecutor(connection).migrate(latest)


class ConcurrentPromotionPerUserTests(TransactionTestCase):
    def setup_claim(self):
        user, _, _, hotel, _, _, selection = fixtures()
        service = BookingService()
        quote = service.create_quote(selection, user)
        hold = service.create_room_hold({'quote_id': quote['quote_id']}, user)
        promotion = Promotion.objects.create(hotel=hotel, code='ACCOUNT', name='Một tài khoản',
            discount_type='fixed', discount_value=100_000, start_date=timezone.localdate(),
            end_date=timezone.localdate(), per_user_limit=1)
        return user, hotel, hold, promotion

    @skipUnlessDBFeature('has_select_for_update')
    def test_simultaneous_apply_for_same_account_reserves_once_and_rejects_stale_quote(self):
        user, hotel, hold, promotion = self.setup_claim()
        barrier = Barrier(2)

        def apply(_):
            try:
                current_user = get_user_model().objects.get(pk=user.pk)
                barrier.wait(timeout=15)
                BookingService().apply_hold_promotion(hold['hold_id'], {
                    'quote_id': hold['quote_id'], 'promotion_code': promotion.code,
                }, current_user)
                return 'reserved'
            except BookingError as error:
                return error.code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(apply, range(2)))
        self.assertCountEqual(results, ['reserved', 'quote_changed'])
        self.assertEqual(promotion_hold_counts(hotel.pk, user_id=user.pk), {promotion.pk: 1})
        self.assertEqual(promotion_booking_counts(hotel.pk, user_id=user.pk), {})

    @skipUnlessDBFeature('has_select_for_update')
    def test_simultaneous_reholds_for_same_account_share_one_new_claim(self):
        user, hotel, hold, promotion = self.setup_claim()
        service = BookingService()
        accepted = service.apply_hold_promotion(hold['hold_id'], {
            'quote_id': hold['quote_id'], 'promotion_code': promotion.code,
        }, user)
        service.release_hold(accepted['hold_id'], user)
        barrier = Barrier(2)

        def rehold(_):
            try:
                current_user = get_user_model().objects.get(pk=user.pk)
                barrier.wait(timeout=15)
                return BookingService().create_room_hold({'quote_id': accepted['quote_id']}, current_user)['hold_id']
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(rehold, range(2)))
        self.assertEqual(results[0], results[1])
        self.assertEqual(promotion_hold_counts(hotel.pk, user_id=user.pk), {promotion.pk: 1})
        self.assertEqual(RoomHold.objects.filter(user=user, is_active=True).count(), 1)
