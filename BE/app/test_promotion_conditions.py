from copy import deepcopy
from datetime import timedelta
import json

from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase, TransactionTestCase
from django.utils import timezone

from app.models import Booking, BookingQuote, Hotel, Promotion, RoomAvailability, RoomHold
from app.services.booking_service import BookingService
from app.tests import booking_request, fixtures


class PromotionConditionManagementTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, _, _, _ = fixtures()
        self.client.force_login(self.vendor)
        self.collection = '/api/vendor/promotions/'
        today = timezone.localdate()
        self.payload = {'code': 'LONGSTAY', 'name': 'Ưu đãi lưu trú', 'discount_type': 'percentage',
                        'discount_value': 20, 'start_date': today.isoformat(), 'end_date': today.isoformat()}
        self.promotion = Promotion.objects.create(hotel=self.hotel, **self.payload, usage_count=7,
                                                  min_nights=3, min_subtotal=2_000_000)
        self.path = f'{self.collection}{self.promotion.pk}/'

    def edit(self, payload, client=None, **headers):
        return (client or self.client).patch(self.path, json.dumps(payload),
                                             content_type='application/json', **headers)

    def create(self, payload):
        return self.client.post(self.collection, json.dumps(payload), content_type='application/json')

    def test_omitted_create_conditions_keep_legacy_eligibility_and_get_exposes_values(self):
        response = self.create({**self.payload, 'code': 'DEFAULT'})
        self.assertEqual(response.status_code, 200)
        promo = Promotion.objects.get(pk=response.json()['id'])
        self.assertEqual((promo.min_nights, promo.min_subtotal), (1, 0))
        listed = {row['id']: row for row in self.client.get(self.collection).json()['promotions']}
        self.assertEqual((listed[promo.pk]['min_nights'], listed[promo.pk]['min_subtotal']), (1, 0))
        self.assertEqual((listed[self.promotion.pk]['min_nights'], listed[self.promotion.pk]['min_subtotal']),
                         (3, 2_000_000))

    def test_explicit_conditions_and_inclusive_maximums_are_accepted_on_create_and_patch(self):
        response = self.create({**self.payload, 'code': 'MAXIMUM', 'min_nights': 30,
                                'min_subtotal': 1_000_000_000})
        self.assertEqual(response.status_code, 200)
        promo = Promotion.objects.get(pk=response.json()['id'])
        self.assertEqual((promo.min_nights, promo.min_subtotal), (30, 1_000_000_000))
        response = self.edit({'min_nights': 1, 'min_subtotal': 0})
        self.assertEqual(response.status_code, 200)
        self.assertEqual((response.json()['promotion']['min_nights'],
                          response.json()['promotion']['min_subtotal']), (1, 0))

    def test_partial_patch_retains_other_conditions_usage_and_creation_time(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        response = self.edit({'min_nights': 4})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), {**before, 'min_nights': 4})
        response = self.edit({'name': 'Tên mới'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual((response.json()['promotion']['min_nights'],
                          response.json()['promotion']['min_subtotal']), (4, 2_000_000))

    def test_invalid_conditions_reject_entire_create_or_patch_with_field_errors(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        invalid = {
            'min_nights': [0, -1, 31, True, False, 2.5, '3', None, [], {}],
            'min_subtotal': [-1, 1_000_000_001, True, False, 10.5, '1000000', None, [], {}],
        }
        for field, values in invalid.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    response = self.edit({'name': 'Không được ghi', field: value})
                    self.assertEqual(response.status_code, 400)
                    self.assertIn(field, response.json()['fields'])
                    self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
                    response = self.create({**self.payload, 'code': 'INVALID', field: value})
                    self.assertEqual(response.status_code, 400)
                    self.assertIn(field, response.json()['fields'])
                    self.assertEqual(Promotion.objects.count(), 1)

    def test_condition_edits_require_owned_hotel_vendor_and_csrf(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='condition-other', address='Huế')
        promo = Promotion.objects.create(hotel=foreign, **self.payload)
        response = self.client.patch(f'{self.collection}{promo.pk}/', json.dumps({'min_nights': 10}),
                                     content_type='application/json')
        self.assertEqual(response.status_code, 404)
        customer_client = Client()
        customer_client.force_login(self.user)
        self.assertEqual(self.edit({'min_nights': 10}, client=customer_client).status_code, 403)
        self.assertEqual(self.edit({'min_nights': 10}, client=Client()).status_code, 403)
        csrf_client = Client(enforce_csrf_checks=True)
        csrf_client.force_login(self.vendor)
        self.assertEqual(self.edit({'min_nights': 10}, client=csrf_client).status_code, 403)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
        token = csrf_client.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.edit({'min_nights': 10}, client=csrf_client, HTTP_X_CSRFTOKEN=token).status_code,
                         200)

    def test_database_constraints_guard_bulk_writes_outside_api_validation(self):
        for values in [{'min_nights': 0}, {'min_nights': 31}, {'min_subtotal': -1},
                       {'min_subtotal': 1_000_000_001}]:
            with self.subTest(values=values):
                with self.assertRaises(IntegrityError), transaction.atomic():
                    Promotion.objects.filter(pk=self.promotion.pk).update(**values)
        self.promotion.refresh_from_db()
        self.assertEqual((self.promotion.min_nights, self.promotion.min_subtotal), (3, 2_000_000))


class HoldPromotionConditionTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, _, self.selection = fixtures()
        self.service = BookingService()
        self.client.force_login(self.user)
        quote = self.service.create_quote(self.selection, self.user)
        self.hold = self.service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        today = timezone.localdate()
        self.promotion = Promotion.objects.create(hotel=self.hotel, code='ELIGIBLE', name='Ưu đãi',
            discount_type=Promotion.TYPE_PERCENTAGE, discount_value=20, start_date=today, end_date=today)

    def apply(self, code='ELIGIBLE', held=None, **extra):
        held = held or self.hold
        return self.client.post(f'/api/holds/{held["hold_id"]}/promotion/', json.dumps({
            'quote_id': held['quote_id'], 'promotion_code': code, **extra,
        }), content_type='application/json')

    def state(self):
        return {
            'quotes': list(BookingQuote.objects.order_by('pk').values()),
            'holds': list(RoomHold.objects.order_by('pk').values()),
            'lines': list(RoomHold.objects.get(hold_id=self.hold['hold_id']).lines.values()),
            'stock': list(RoomAvailability.objects.order_by('pk').values()),
            'usage': Promotion.objects.get(pk=self.promotion.pk).usage_count,
        }

    def expect_ineligible(self, held=None, **extra):
        before = deepcopy(self.state())
        response = self.apply(held=held, **extra)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_not_eligible')
        self.assertIn('promotion_code', response.json()['fields'])
        self.assertEqual(self.state(), before)
        return response.json()['fields']['promotion_code']

    def test_minimum_stay_uses_calendar_dates_and_exact_boundary_is_eligible(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(min_nights=3)
        # The stored price display cannot replace the authoritative selection dates.
        quote = BookingQuote.objects.get(quote_id=self.hold['quote_id'])
        quote.price = {**quote.price, 'nights': 100}
        quote.save(update_fields=['price'])
        message = self.expect_ineligible(min_nights=1, min_subtotal=0, nights=100)
        self.assertIn('ít nhất 3 đêm', message)
        Promotion.objects.filter(pk=self.promotion.pk).update(min_nights=2)
        applied = self.apply().json()
        self.assertEqual(applied['price']['discount_amount'], 200_000)
        self.assertEqual(applied['hold_id'], self.hold['hold_id'])
        self.assertEqual(applied['expires_at'], self.hold['expires_at'])

    def test_room_nights_do_not_satisfy_long_stays_but_subtotal_includes_all_rooms(self):
        self.service.release_hold(self.hold['hold_id'], self.user)
        self.room.total_rooms = 2
        self.room.save(update_fields=['total_rooms'])
        RoomAvailability.objects.filter(room_type=self.room).update(total_rooms=2, available_rooms=2)
        selection = {**self.selection, 'guests': {'rooms': 2, 'adults': 2, 'children': 0},
                     'room_selections': [{'room_type_id': self.room.pk, 'quantity': 2}]}
        quote = self.service.create_quote(selection, self.user)
        self.hold = self.service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        self.assertEqual(self.hold['price']['subtotal'], 2_000_000)
        Promotion.objects.filter(pk=self.promotion.pk).update(min_nights=3, min_subtotal=2_000_000)
        self.assertIn('ít nhất 3 đêm', self.expect_ineligible())
        Promotion.objects.filter(pk=self.promotion.pk).update(min_nights=2)
        response = self.apply()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['price']['discount_amount'], 400_000)

    def test_room_subtotal_one_dong_below_minimum_fails_even_when_total_with_tax_is_higher(self):
        self.assertEqual(self.hold['price']['subtotal'], 1_000_000)
        self.assertEqual(self.hold['price']['total'], 1_100_000)
        Promotion.objects.filter(pk=self.promotion.pk).update(min_subtotal=1_000_001)
        message = self.expect_ineligible(subtotal=1_100_000, total=1_100_000)
        self.assertIn('1.000.001 ₫', message)
        self.assertIn('trước giảm giá và thuế', message)
        Promotion.objects.filter(pk=self.promotion.pk).update(min_subtotal=1_000_000)
        self.assertEqual(self.apply().status_code, 200)

    def test_failed_replacement_preserves_existing_discount_and_success_uses_original_subtotal(self):
        applied = self.apply().json()
        replacement = Promotion.objects.create(hotel=self.hotel, code='REPLACEMENT', name='Mã thay thế',
            discount_type=Promotion.TYPE_FIXED, discount_value=50_000, start_date=timezone.localdate(),
            end_date=timezone.localdate(), min_subtotal=1_000_001)
        before = deepcopy(self.state())
        response = self.apply(replacement.code, held=applied)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_not_eligible')
        self.assertEqual(self.state(), before)
        replacement.min_subtotal = 1_000_000
        replacement.save(update_fields=['min_subtotal'])
        response = self.apply(replacement.code, held=applied)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['price']['discounted_subtotal'], 950_000)
        self.assertEqual(response.json()['price']['total'], 1_045_000)

    def test_removing_code_is_allowed_after_conditions_become_ineligible(self):
        applied = self.apply().json()
        Promotion.objects.filter(pk=self.promotion.pk).update(min_nights=3, min_subtotal=2_000_000)
        message = self.expect_ineligible(held=applied)
        self.assertIn('3 đêm', message)
        self.assertIn('2.000.000 ₫', message)
        response = self.apply('', held=applied)
        self.assertEqual(response.status_code, 200)
        cleared = response.json()
        self.assertEqual(cleared['price']['promotion'], None)
        self.assertEqual(cleared['price']['total'], self.hold['price']['total'])
        self.assertEqual(cleared['expires_at'], self.hold['expires_at'])

    def test_eligibility_uses_quoted_rates_not_current_inventory_rates(self):
        RoomAvailability.objects.filter(room_type=self.room).update(price=2_000_000)
        Promotion.objects.filter(pk=self.promotion.pk).update(min_subtotal=2_000_000)
        self.expect_ineligible()
        RoomAvailability.objects.filter(room_type=self.room).update(price=100_000)
        Promotion.objects.filter(pk=self.promotion.pk).update(min_subtotal=1_000_000)
        self.assertEqual(self.apply().status_code, 200)

    def test_vendor_edits_do_not_revoke_accepted_quote_and_booking_replay_counts_once(self):
        applied = self.apply().json()
        vendor_client = Client()
        vendor_client.force_login(self.vendor)
        response = vendor_client.patch(f'/api/vendor/promotions/{self.promotion.pk}/', json.dumps({
            'min_nights': 30, 'min_subtotal': 1_000_000_000,
        }), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        payload = booking_request(applied)
        created = self.service.create_booking(payload, self.user)
        replayed = self.service.create_booking(payload, self.user)
        self.assertTrue(created.created)
        self.assertFalse(replayed.created)
        self.assertEqual(created.booking.pk, replayed.booking.pk)
        self.assertEqual(created.booking.price, applied['price'])
        self.assertEqual(created.booking.total, 880_000)
        self.assertEqual(Booking.objects.count(), 1)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 1)


class PromotionConditionMigrationTests(TransactionTestCase):
    def test_existing_promotions_receive_permissive_defaults_without_altering_discount_or_usage(self):
        before = [('app', '0016_promotion_hotel_code_unique')]
        after = [('app', '0017_promotion_conditions')]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate(before)
            historical = executor.loader.project_state(before).apps
            hotel = historical.get_model('app', 'Hotel').objects.create(
                name='Khách sạn cũ', slug='legacy-condition-migration', address='Hà Nội')
            promo = historical.get_model('app', 'Promotion').objects.create(
                hotel=hotel, code='LEGACY', name='Mã cũ', discount_type='fixed', discount_value=100_000,
                start_date=timezone.localdate(), end_date=timezone.localdate(), usage_count=9)
            executor = MigrationExecutor(connection)
            executor.migrate(after)
            migrated = executor.loader.project_state(after).apps.get_model('app', 'Promotion').objects.get(pk=promo.pk)
            self.assertEqual((migrated.min_nights, migrated.min_subtotal), (1, 0))
            self.assertEqual((migrated.discount_value, migrated.usage_count), (100_000, 9))
        finally:
            MigrationExecutor(connection).migrate(latest)
