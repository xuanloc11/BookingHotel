from copy import deepcopy
from datetime import date, timedelta
import json

from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase, TransactionTestCase
from django.utils import timezone

from app.models import Booking, BookingQuote, Hotel, Promotion, RoomAvailability, RoomHold
from app.services.booking_service import BookingService
from app.tests import booking_request, fixtures


class PromotionStayDateManagementTests(TestCase):
    def setUp(self):
        self.user, _, self.vendor, self.hotel, _, _, _ = fixtures()
        self.client.force_login(self.vendor)
        self.collection = '/api/vendor/promotions/'
        today = timezone.localdate().isoformat()
        self.payload = {'code': 'STAYDATES', 'name': 'Ưu đãi ngày lưu trú', 'discount_type': 'percentage',
                        'discount_value': 20, 'start_date': today, 'end_date': today}
        self.promotion = Promotion.objects.create(hotel=self.hotel, **self.payload, usage_count=7,
            min_nights=2, min_subtotal=500_000, stay_start_date=date(2027, 1, 1), stay_end_date=date(2027, 2, 1))
        self.path = f'{self.collection}{self.promotion.pk}/'

    def edit(self, payload, client=None, **headers):
        return (client or self.client).patch(self.path, json.dumps(payload),
                                             content_type='application/json', **headers)

    def create(self, payload):
        return self.client.post(self.collection, json.dumps(payload), content_type='application/json')

    def test_omitted_or_null_bounds_create_unrestricted_promotions_and_get_exposes_iso_or_null(self):
        for fields in [{}, {'stay_start_date': None, 'stay_end_date': None}]:
            with self.subTest(fields=fields):
                response = self.create({**self.payload, 'code': f'DEFAULT{len(fields)}', **fields})
                self.assertEqual(response.status_code, 200)
                promotion = Promotion.objects.get(pk=response.json()['id'])
                self.assertIsNone(promotion.stay_start_date)
                self.assertIsNone(promotion.stay_end_date)
        listed = {row['id']: row for row in self.client.get(self.collection).json()['promotions']}
        self.assertEqual((listed[self.promotion.pk]['stay_start_date'], listed[self.promotion.pk]['stay_end_date']),
                         ('2027-01-01', '2027-02-01'))
        for promotion_id, row in listed.items():
            if promotion_id != self.promotion.pk:
                self.assertIsNone(row['stay_start_date'])
                self.assertIsNone(row['stay_end_date'])

    def test_create_accepts_one_sided_bounds_and_a_valid_leap_day_independently_of_booking_dates(self):
        for index, bounds in enumerate([
            {'stay_start_date': '2028-02-29'}, {'stay_end_date': '2028-03-01'},
            {'stay_start_date': '2028-02-29', 'stay_end_date': '2028-03-01'},
        ]):
            with self.subTest(bounds=bounds):
                response = self.create({**self.payload, 'code': f'LEAP{index}', **bounds})
                self.assertEqual(response.status_code, 200)
                row = Promotion.objects.get(pk=response.json()['id'])
                self.assertEqual(row.start_date.isoformat(), self.payload['start_date'])
                self.assertEqual(row.end_date.isoformat(), self.payload['end_date'])
                for field, value in bounds.items():
                    self.assertEqual(getattr(row, field).isoformat(), value)

    def test_partial_updates_preserve_omitted_bounds_and_usage_and_explicit_null_clears_each_bound(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        response = self.edit({'stay_start_date': '2027-01-02'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk),
                         {**before, 'stay_start_date': date(2027, 1, 2)})
        response = self.edit({'name': 'Tên mới'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['promotion']['stay_start_date'], '2027-01-02')
        self.assertEqual(response.json()['promotion']['stay_end_date'], '2027-02-01')
        response = self.edit({'stay_start_date': None})
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.json()['promotion']['stay_start_date'])
        self.assertEqual(response.json()['promotion']['stay_end_date'], '2027-02-01')
        response = self.edit({'stay_end_date': None})
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.json()['promotion']['stay_end_date'])
        self.assertEqual(response.json()['promotion']['usage_count'], 7)
        self.assertEqual(Promotion.objects.get(pk=self.promotion.pk).created_at, before['created_at'])

    def test_invalid_dates_reject_the_entire_create_or_patch(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        for field in ['stay_start_date', 'stay_end_date']:
            for value in ['', ' ', '2027-02-29', '2028-02-30', '20270101', '2027-1-01',
                          '2027-W01-1', '2027-01-01T00:00:00Z', '2027-01-01 ',
                          True, False, 20270101, 2.0, [], {}]:
                with self.subTest(field=field, value=value):
                    response = self.edit({'name': 'Không được lưu', field: value})
                    self.assertEqual(response.status_code, 400)
                    self.assertIn(field, response.json()['fields'])
                    self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
                    response = self.create({**self.payload, 'code': 'INVALID', field: value})
                    self.assertEqual(response.status_code, 400)
                    self.assertIn(field, response.json()['fields'])
                    self.assertEqual(Promotion.objects.count(), 1)

    def test_equal_reversed_and_invalid_partial_ranges_are_rejected_atomically(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        for fields in [
            {'stay_start_date': '2027-01-01', 'stay_end_date': '2027-01-01'},
            {'stay_start_date': '2027-02-01', 'stay_end_date': '2027-01-01'},
            {'stay_start_date': '2027-02-01'}, {'stay_end_date': '2027-01-01'},
        ]:
            with self.subTest(fields=fields):
                response = self.edit({'name': 'Không được lưu', **fields})
                self.assertEqual(response.status_code, 400)
                self.assertIn('stay_end_date', response.json()['fields'])
                self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
        response = self.create({**self.payload, 'code': 'SAMEDAY',
                               'stay_start_date': '2027-01-01', 'stay_end_date': '2027-01-01'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(Promotion.objects.count(), 1)

    def test_bound_edits_require_vendor_ownership_and_csrf(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='stay-date-other', address='Huế')
        promotion = Promotion.objects.create(hotel=foreign, **self.payload)
        response = self.client.patch(f'{self.collection}{promotion.pk}/',
            json.dumps({'stay_start_date': '2027-01-01'}), content_type='application/json')
        self.assertEqual(response.status_code, 404)
        customer = Client()
        customer.force_login(self.user)
        self.assertEqual(self.edit({'stay_start_date': None}, client=customer).status_code, 403)
        self.assertEqual(self.edit({'stay_start_date': None}, client=Client()).status_code, 403)
        csrf_client = Client(enforce_csrf_checks=True)
        csrf_client.force_login(self.vendor)
        self.assertEqual(self.edit({'stay_start_date': None}, client=csrf_client).status_code, 403)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
        token = csrf_client.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.edit({'stay_start_date': None}, client=csrf_client,
                                   HTTP_X_CSRFTOKEN=token).status_code, 200)

    def test_database_constraint_rejects_empty_ranges_and_accepts_unbounded_sides(self):
        for end in [date(2027, 1, 1), date(2026, 12, 31)]:
            with self.subTest(end=end):
                with self.assertRaises(IntegrityError), transaction.atomic():
                    Promotion.objects.filter(pk=self.promotion.pk).update(stay_end_date=end)
        for bounds in [{'stay_start_date': None}, {'stay_start_date': date(2028, 1, 1), 'stay_end_date': None},
                       {'stay_start_date': None, 'stay_end_date': None}]:
            Promotion.objects.filter(pk=self.promotion.pk).update(**bounds)
            self.promotion.refresh_from_db()
            for field, value in bounds.items():
                self.assertEqual(getattr(self.promotion, field), value)


class HoldPromotionStayDateTests(TestCase):
    def setUp(self):
        self.user, _, self.vendor, self.hotel, _, _, self.selection = fixtures()
        self.service = BookingService()
        self.client.force_login(self.user)
        quote = self.service.create_quote(self.selection, self.user)
        self.hold = self.service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        self.start = date.fromisoformat(self.selection['check_in'])
        self.end = date.fromisoformat(self.selection['check_out'])
        today = timezone.localdate()
        self.promotion = Promotion.objects.create(hotel=self.hotel, code='STAYDATES', name='Ưu đãi lưu trú',
            discount_type='percentage', discount_value=20, start_date=today, end_date=today)

    def apply(self, *, held=None, code='STAYDATES', **extra):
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
            'usage': list(Promotion.objects.order_by('pk').values_list('pk', 'usage_count')),
        }

    def expect_rejected(self, **extra):
        before = deepcopy(self.state())
        response = self.apply(**extra)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_not_eligible')
        self.assertIn('promotion_code', response.json()['fields'])
        self.assertEqual(self.state(), before)
        return response.json()['fields']['promotion_code']

    def test_exact_check_in_and_check_out_boundaries_accept_entire_stay_after_booking_window(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(stay_start_date=self.start, stay_end_date=self.end)
        response = self.apply()
        self.assertEqual(response.status_code, 200)
        applied = response.json()
        self.assertEqual(applied['price']['total'], 880_000)
        self.assertEqual(applied['selection'], self.selection)
        self.assertEqual(applied['expires_at'], self.hold['expires_at'])
        self.assertEqual(applied['hold_id'], self.hold['hold_id'])

    def test_one_day_early_arrival_and_one_day_late_departure_are_rejected_using_stored_selection(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(stay_start_date=self.start + timedelta(days=1))
        message = self.expect_rejected(check_in=(self.start + timedelta(days=1)).isoformat(),
                                       check_out=self.end.isoformat())
        self.assertIn(f'nhận phòng từ {(self.start + timedelta(days=1)).strftime("%d/%m/%Y")}', message)
        Promotion.objects.filter(pk=self.promotion.pk).update(stay_start_date=None,
                                                              stay_end_date=self.end - timedelta(days=1))
        message = self.expect_rejected(check_out=(self.end - timedelta(days=1)).isoformat())
        self.assertIn(f'trả phòng chậm nhất {(self.end - timedelta(days=1)).strftime("%d/%m/%Y")}', message)

    def test_one_sided_and_cleared_bounds_accept_stays_on_the_allowed_side(self):
        held = self.hold
        for bounds in [{'stay_start_date': self.start, 'stay_end_date': None},
                       {'stay_start_date': None, 'stay_end_date': self.end},
                       {'stay_start_date': None, 'stay_end_date': None}]:
            with self.subTest(bounds=bounds):
                Promotion.objects.filter(pk=self.promotion.pk).update(**bounds)
                response = self.apply(held=held)
                self.assertEqual(response.status_code, 200)
                held = response.json()
                self.assertEqual(held['price']['total'], 880_000)

    def test_all_requirements_are_combined_and_failed_replacement_keeps_the_current_discount(self):
        applied = self.apply().json()
        # A failed replacement must also keep a previously accepted code that no longer qualifies.
        Promotion.objects.filter(pk=self.promotion.pk).update(stay_start_date=self.end + timedelta(days=1))
        replacement = Promotion.objects.create(hotel=self.hotel, code='NARROW', name='Mã giới hạn',
            discount_type='fixed', discount_value=50_000, start_date=timezone.localdate(), end_date=timezone.localdate(),
            stay_start_date=self.start + timedelta(days=1), stay_end_date=self.end, min_nights=3,
            min_subtotal=1_000_001)
        message = self.expect_rejected(held=applied, code=replacement.code)
        self.assertIn('nhận phòng từ', message)
        self.assertIn('ít nhất 3 đêm', message)
        self.assertIn('1.000.001 ₫', message)
        self.assertEqual(RoomHold.objects.get(hold_id=self.hold['hold_id']).quote.price, applied['price'])

    def test_removing_an_applied_code_is_allowed_after_the_stay_window_is_tightened(self):
        applied = self.apply().json()
        Promotion.objects.filter(pk=self.promotion.pk).update(stay_start_date=self.start + timedelta(days=1),
                                                              stay_end_date=self.end + timedelta(days=1))
        self.expect_rejected(held=applied)
        Promotion.objects.filter(pk=self.promotion.pk).update(
            start_date=timezone.localdate() - timedelta(days=2), end_date=timezone.localdate() - timedelta(days=1))
        response = self.apply(held=applied, code='')
        self.assertEqual(response.status_code, 200)
        cleared = response.json()
        self.assertIsNone(cleared['price']['promotion'])
        self.assertEqual(cleared['price']['total'], self.hold['price']['total'])
        self.assertEqual(cleared['expires_at'], self.hold['expires_at'])

    def test_accepted_quote_remains_bookable_after_vendor_changes_stay_window_and_replay_counts_once(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(stay_start_date=self.start, stay_end_date=self.end)
        applied = self.apply().json()
        vendor = Client()
        vendor.force_login(self.vendor)
        response = vendor.patch(f'/api/vendor/promotions/{self.promotion.pk}/', json.dumps({
            'stay_start_date': (self.end + timedelta(days=10)).isoformat(), 'stay_end_date': None,
        }), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        payload = booking_request(applied)
        created = self.service.create_booking(payload, self.user)
        replay = self.service.create_booking(payload, self.user)
        self.assertTrue(created.created)
        self.assertFalse(replay.created)
        self.assertEqual(created.booking.pk, replay.booking.pk)
        self.assertEqual(created.booking.price, applied['price'])
        self.assertEqual(created.booking.total, 880_000)
        self.assertEqual(Booking.objects.count(), 1)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 1)


class PromotionStayDateMigrationTests(TransactionTestCase):
    def test_existing_promotions_have_unrestricted_bounds_and_keep_conditions_discount_and_usage(self):
        before = [('app', '0017_promotion_conditions')]
        after = [('app', '0018_promotion_stay_dates')]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate(before)
            historical = executor.loader.project_state(before).apps
            hotel = historical.get_model('app', 'Hotel').objects.create(
                name='Khách sạn cũ', slug='legacy-stay-window', address='Hà Nội')
            promotion = historical.get_model('app', 'Promotion').objects.create(
                hotel=hotel, code='LEGACY', name='Mã cũ', discount_type='fixed', discount_value=100_000,
                start_date=timezone.localdate(), end_date=timezone.localdate(), usage_count=9,
                min_nights=3, min_subtotal=2_000_000)
            executor = MigrationExecutor(connection)
            executor.migrate(after)
            migrated = executor.loader.project_state(after).apps.get_model('app', 'Promotion').objects.get(pk=promotion.pk)
            self.assertIsNone(migrated.stay_start_date)
            self.assertIsNone(migrated.stay_end_date)
            self.assertEqual((migrated.discount_value, migrated.usage_count), (100_000, 9))
            self.assertEqual((migrated.min_nights, migrated.min_subtotal), (3, 2_000_000))
        finally:
            MigrationExecutor(connection).migrate(latest)
