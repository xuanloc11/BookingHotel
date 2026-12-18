from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone as datetime_timezone
import json
from threading import Event
from unittest.mock import patch

from django.db import connection, connections, transaction
from django.test import Client, TestCase, TransactionTestCase, skipUnlessDBFeature
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from app.models import Booking, BookingQuote, BookingRoom, Hotel, RoomAvailability, RoomHold, RoomHoldLine
from app.services.booking_service import BookingService
from app.services.inventory_service import InventoryService
from app.tests import booking_request, fixtures


class BulkRoomPriceTests(TestCase):
    path = '/api/vendor/inventory/prices/'

    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, self.second, self.selection = fixtures()
        self.client.force_login(self.vendor)
        self.start = date.fromisoformat(self.selection['check_in'])
        self.payload = {'room_type_id': self.room.pk, 'start_date': self.start.isoformat(),
                        'end_date': (self.start + timedelta(days=1)).isoformat(),
                        'weekdays': [0, 1, 2, 3, 4, 5, 6], 'nightly_rate': 765432}
        self.inventory = InventoryService()

    def edit(self, payload=None, client=None, **headers):
        return (client or self.client).put(self.path, json.dumps(self.payload if payload is None else payload),
                                         content_type='application/json', **headers)

    def stock(self):
        return list(RoomAvailability.objects.order_by('pk').values())

    def snapshots(self):
        return deepcopy({
            'quotes': list(BookingQuote.objects.order_by('pk').values()),
            'holds': list(RoomHold.objects.order_by('pk').values()),
            'hold_lines': list(RoomHoldLine.objects.order_by('pk').values()),
            'bookings': list(Booking.objects.order_by('pk').values()),
            'booking_rooms': list(BookingRoom.objects.order_by('pk').values()),
        })

    def test_base_adjustment_rounds_half_up_and_retries_never_compound(self):
        self.room.base_price = 400005
        self.room.save(update_fields=['base_price'])
        for percent, rate in [(10, 440006), (-10, 360005), (-99, 4000), (100, 800010), (0, 400005)]:
            data = dict(self.payload, adjustment_percent=percent, expected_base_price=400005, nightly_rate=rate)
            for _ in range(2):
                response = self.edit(data)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['nightly_rate'], rate)
                rows = RoomAvailability.objects.filter(room_type=self.room, date__in=response.json()['updated_dates'])
                self.assertEqual(list(rows.values_list('price', flat=True)), [rate, rate])

    def test_adjustment_outside_rate_limits_cannot_be_clamped_or_saved(self):
        before = self.stock()
        for base, percent, calculated, clamped in [(1, -99, 0, 1),
                                                  (1_000_000_000, 100, 2_000_000_000, 1_000_000_000)]:
            self.room.base_price = base
            self.room.save(update_fields=['base_price'])
            for rate in (calculated, clamped):
                response = self.edit(dict(self.payload, adjustment_percent=percent,
                                          expected_base_price=base, nightly_rate=rate))
                self.assertEqual(response.status_code, 400)
        self.assertEqual(self.stock(), before)

    def test_stale_base_conflict_preserves_prices_even_if_preview_rounds_to_same_rate(self):
        self.room.base_price = 400001
        self.room.save(update_fields=['base_price'])
        before = self.stock()
        response = self.edit(dict(self.payload, adjustment_percent=-99, expected_base_price=400000, nightly_rate=4000))
        self.assertEqual(response.status_code, 409)
        self.assertEqual(before, self.stock())

    def test_invalid_adjustments_and_mismatched_preview_never_write(self):
        before = self.stock()
        data = dict(self.payload, adjustment_percent=0, expected_base_price=self.room.base_price,
                    nightly_rate=self.room.base_price)
        for field, invalid in [('adjustment_percent', [-100, 101, True, '0', 0.5, None]),
                               ('expected_base_price', [False, 0, None, '100']),
                               ('nightly_rate', [self.room.base_price + 1])]:
            for value in invalid:
                with self.subTest(field=field, value=value):
                    self.assertEqual(self.edit({**data, field: value}).status_code, 400)
            self.assertEqual(self.edit({k: v for k, v in data.items() if k != field}).status_code, 400)
        self.assertEqual(self.stock(), before)

    def test_selected_weekdays_update_only_price_and_missing_dates_get_gross_allocation(self):
        self.room.total_rooms = 6
        self.room.save(update_fields=['total_rooms'])
        legacy, gross, excluded = list(RoomAvailability.objects.filter(room_type=self.room).order_by('date'))
        RoomAvailability.objects.filter(pk=legacy.pk).update(total_rooms=None, available_rooms=2, blocked_rooms=1, version=11)
        RoomAvailability.objects.filter(pk=gross.pk).update(total_rooms=8, available_rooms=5, blocked_rooms=2, version=7)
        foreign_room_day = RoomAvailability.objects.create(room_type=self.second, date=self.start,
            price=123000, total_rooms=2, available_rooms=2, blocked_rooms=0, version=4)
        before = {row['id']: row for row in self.stock()}
        missing_date = self.start + timedelta(days=3)
        selected = [self.start, self.start + timedelta(days=1), missing_date]
        response = self.edit({**self.payload, 'end_date': missing_date.isoformat(),
                              'weekdays': [day.weekday() for day in reversed(selected)]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {
            'room_type_id': self.room.pk, 'nightly_rate': self.payload['nightly_rate'],
            'updated_days': 3, 'updated_dates': [day.isoformat() for day in selected],
        })
        after = {row['id']: row for row in self.stock()}
        for row_id, original in before.items():
            expected = {**original, 'price': self.payload['nightly_rate']} if row_id in {legacy.pk, gross.pk} else original
            self.assertEqual(after[row_id], expected)
        self.assertEqual(after[excluded.pk], before[excluded.pk])
        self.assertEqual(after[foreign_room_day.pk], before[foreign_room_day.pk])
        created = RoomAvailability.objects.get(room_type=self.room, date=missing_date)
        self.assertEqual((created.price, created.total_rooms, created.available_rooms, created.blocked_rooms, created.version),
                         (self.payload['nightly_rate'], 6, 6, 0, 0))
        self.room.refresh_from_db()
        self.assertEqual(self.room.base_price, 500000)

    def test_repeating_same_operation_is_idempotent_including_created_rows(self):
        RoomAvailability.objects.filter(room_type=self.room).delete()
        first = self.edit()
        before = self.stock()
        self.assertEqual(first.status_code, 200)
        with CaptureQueriesContext(connection) as queries:
            second = self.edit()
        self.assertEqual(second.json(), first.json())
        self.assertEqual(self.stock(), before)
        self.assertFalse(any(query['sql'].lstrip().upper().startswith(('INSERT', 'UPDATE', 'DELETE')) for query in queries))

    def test_pending_hotel_owner_can_set_rates_and_lock_ownership_is_rechecked(self):
        Hotel.objects.filter(pk=self.hotel.pk).update(status=Hotel.STATUS_PENDING)
        with patch.object(InventoryService, 'lock_hotel', wraps=self.inventory.lock_hotel) as lock:
            self.assertEqual(self.edit().status_code, 200)
            lock.assert_called_once_with(self.hotel.pk, approved=False)
        before = self.stock()
        with patch.object(InventoryService, 'lock_hotel', return_value=Hotel(owner_id=self.other.pk)):
            self.assertEqual(self.edit().status_code, 404)
        self.assertEqual(self.stock(), before)

    def test_authentication_vendor_ownership_and_csrf_are_enforced(self):
        customer = Client()
        customer.force_login(self.user)
        for client in (Client(), customer):
            self.assertEqual(self.edit(client=client).status_code, 403)
        self.assertEqual(self.edit({**self.payload, 'room_type_id': 2 ** 63 - 1}).status_code, 404)
        foreign = Hotel.objects.create(name='Khách sạn khác', address='Huế', slug='bulk-foreign')
        foreign_room = foreign.room_types.create(name='Other room', base_price=100000, total_rooms=3)
        before = self.stock()
        self.assertEqual(self.edit({**self.payload, 'room_type_id': foreign_room.pk}).status_code, 404)
        self.assertEqual(self.stock(), before)
        csrf = Client(enforce_csrf_checks=True)
        csrf.force_login(self.vendor)
        self.assertEqual(self.edit(client=csrf).status_code, 403)
        token = csrf.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.edit(client=csrf, HTTP_X_CSRFTOKEN=token).status_code, 200)
        self.hotel.delete()
        self.assertEqual(self.edit().status_code, 404)

    def test_only_put_and_json_object_requests_are_allowed(self):
        for method in ('get', 'post', 'patch', 'delete', 'head', 'options'):
            with self.subTest(method=method):
                response = getattr(self.client, method)(self.path)
                self.assertEqual(response.status_code, 405)
                self.assertEqual(response.headers['Allow'], 'PUT')
        self.assertEqual(self.client.put(self.path, 'text', content_type='text/plain').status_code, 415)
        self.assertEqual(self.client.put(self.path, '{', content_type='application/json').status_code, 400)
        for payload in ([], None, True, 'not-an-object'):
            with self.subTest(payload=payload):
                self.assertEqual(self.client.put(self.path, json.dumps(payload), content_type='application/json').status_code, 400)

    def test_missing_unknown_fields_and_strict_integer_types_reject_without_writes(self):
        before = self.stock()
        bad = [(field, {key: value for key, value in self.payload.items() if key != field}) for field in self.payload]
        bad += [('owner_id', {**self.payload, 'owner_id': self.vendor.pk}),
                ('total_rooms', {**self.payload, 'total_rooms': 100}),
                ('available_rooms', {**self.payload, 'available_rooms': 100}),
                ('price', {**self.payload, 'price': 100})]
        for field in ('room_type_id', 'nightly_rate'):
            for value in (None, True, False, 1.0, '100', 0, -1, [], {}):
                bad.append((field, {**self.payload, field: value}))
        bad += [('nightly_rate', {**self.payload, 'nightly_rate': 1_000_000_001}),
                ('room_type_id', {**self.payload, 'room_type_id': 2 ** 63})]
        for field, payload in bad:
            with self.subTest(field=field, payload=payload):
                with patch.object(InventoryService, 'lock_hotel') as lock:
                    response = self.edit(payload)
                    self.assertEqual(response.status_code, 400)
                    self.assertIn(field, response.json()['fields'])
                    lock.assert_not_called()
                self.assertEqual(self.stock(), before)

    def test_weekday_types_duplicates_and_no_matching_days_are_rejected(self):
        invalid = [None, [], {}, '0,1', 0, True, [True], [False], [1.0], ['1'], [-1], [7],
                   [0, 0], list(range(8)), [[0]], [None]]
        for weekdays in invalid:
            with self.subTest(weekdays=weekdays), patch.object(InventoryService, 'lock_hotel') as lock:
                response = self.edit({**self.payload, 'weekdays': weekdays})
                self.assertEqual(response.status_code, 400)
                self.assertIn('weekdays', response.json()['fields'])
                lock.assert_not_called()
        response = self.edit({**self.payload, 'end_date': self.start.isoformat(),
                              'weekdays': [(self.start.weekday() + 1) % 7]})
        self.assertEqual(response.status_code, 400)
        self.assertIn('weekdays', response.json()['fields'])

    def test_canonical_calendar_dates_and_inclusive_90_and_365_day_boundaries(self):
        today = timezone.localdate()
        for field in ('start_date', 'end_date'):
            for value in (None, True, 20260101, '', '2026-2-03', '20260203', '2026-W06-2',
                          '2026-02-30', '2025-02-29', '2026-02-03T00:00:00Z', ' 2026-02-03'):
                with self.subTest(field=field, value=value), patch.object(InventoryService, 'lock_hotel') as lock:
                    response = self.edit({**self.payload, field: value})
                    self.assertEqual(response.status_code, 400)
                    self.assertIn(field, response.json()['fields'])
                    lock.assert_not_called()
        for fields, error_field in (
            ({'start_date': (today - timedelta(days=1)).isoformat()}, 'start_date'),
            ({'start_date': (today + timedelta(days=366)).isoformat()}, 'start_date'),
            ({'end_date': (self.start - timedelta(days=1)).isoformat()}, 'end_date'),
            ({'end_date': (today + timedelta(days=366)).isoformat()}, 'end_date'),
            ({'end_date': (self.start + timedelta(days=90)).isoformat()}, 'end_date'),
        ):
            with self.subTest(fields=fields):
                response = self.edit({**self.payload, **fields})
                self.assertEqual(response.status_code, 400)
                self.assertIn(error_field, response.json()['fields'])
        for day in (today, today + timedelta(days=365)):
            response = self.edit({**self.payload, 'start_date': day.isoformat(), 'end_date': day.isoformat()})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['updated_dates'], [day.isoformat()])
        response = self.edit({**self.payload, 'end_date': (self.start + timedelta(days=89)).isoformat()})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['updated_days'], 90)

    def test_leap_day_inclusive_end_and_vietnam_day_are_independent_of_active_timezone(self):
        instant = datetime(2028, 2, 28, 18, 0, tzinfo=datetime_timezone.utc)
        payload = {**self.payload, 'start_date': '2028-02-29', 'end_date': '2028-03-01', 'nightly_rate': 1}
        with timezone.override('America/Los_Angeles'), patch('django.utils.timezone.now', return_value=instant):
            self.client.force_login(self.vendor)
            response = self.edit(payload)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['updated_dates'], ['2028-02-29', '2028-03-01'])
            yesterday = self.edit({**payload, 'start_date': '2028-02-28'})
            self.assertEqual(yesterday.status_code, 400)
            self.assertIn('start_date', yesterday.json()['fields'])
        response = self.edit({**self.payload, 'nightly_rate': 1_000_000_000})
        self.assertEqual(response.status_code, 200)

    def test_failure_after_bulk_update_rolls_back_prices_and_missing_rows(self):
        before = self.stock()
        payload = {**self.payload, 'end_date': (self.start + timedelta(days=3)).isoformat()}
        create = RoomAvailability.objects.bulk_create

        def fail_after_create(*args, **kwargs):
            create(*args, **kwargs)
            raise RuntimeError('Injected write failure')

        with patch.object(RoomAvailability.objects, 'bulk_create', side_effect=fail_after_create):
            with self.assertRaisesRegex(RuntimeError, 'Injected write failure'):
                self.inventory.update_prices(self.hotel.pk, payload, owner_id=self.vendor.pk)
        self.assertEqual(self.stock(), before)

    def test_90_day_operation_has_bounded_queries_and_never_computes_calendar_prices(self):
        payload = {**self.payload, 'end_date': (self.start + timedelta(days=89)).isoformat()}
        with patch.object(InventoryService, 'calendar', side_effect=AssertionError('Must not read occupancy calendar')):
            with CaptureQueriesContext(connection) as queries:
                result = self.inventory.update_prices(self.hotel.pk, payload, owner_id=self.vendor.pk)
        self.assertEqual(result['updated_days'], 90)
        statements = [query['sql'].lstrip().upper() for query in queries]
        self.assertEqual(sum(sql.startswith('SELECT') for sql in statements), 3)
        self.assertEqual(sum(sql.startswith('UPDATE') for sql in statements), 1)
        self.assertEqual(sum(sql.startswith('INSERT') for sql in statements), 1)
        self.assertLessEqual(len(statements), 7)
        self.assertFalse(any('APP_BOOKING' in sql or 'APP_ROOMHOLD' in sql for sql in statements))

    def test_active_holds_bookings_and_old_quotes_keep_snapshots_and_stock_after_repricing(self):
        self.room.total_rooms = 6
        self.room.save(update_fields=['total_rooms'])
        RoomAvailability.objects.filter(room_type=self.room).update(total_rooms=6, available_rooms=6, version=17)
        service = BookingService()
        quote = service.create_quote(self.selection, self.user)
        held = service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        booked_quote = service.create_quote(self.selection, self.other)
        booked_hold = service.create_room_hold({'quote_id': booked_quote['quote_id']}, self.other)
        booked = service.create_booking(booking_request(booked_hold, 'bulk-existing-booking'), self.other).booking
        before = self.snapshots()
        stock = self.stock()
        calendar_before = self.inventory.calendar(self.hotel, self.start, self.start + timedelta(days=2))
        self.assertEqual(self.edit().status_code, 200)
        self.assertEqual(self.snapshots(), before)
        for original, current in zip(stock, self.stock()):
            expected = {**original, 'price': self.payload['nightly_rate']} if original['date'] < self.start + timedelta(days=2) else original
            self.assertEqual(current, expected)
        calendar_after = self.inventory.calendar(self.hotel, self.start, self.start + timedelta(days=2))
        for old_day, new_day in zip(calendar_before[self.room.pk], calendar_after[self.room.pk]):
            self.assertEqual(new_day, {**old_day, 'nightly_rate': self.payload['nightly_rate']})
        new_quote = service.create_quote(self.selection, self.other)
        self.assertEqual([day['unit_price'] for day in new_quote['room_lines'][0]['nightly_rates']],
                         [self.payload['nightly_rate']] * 2)
        self.assertEqual(new_quote['price']['subtotal'], self.payload['nightly_rate'] * 2)
        accepted = service.create_booking(booking_request(held, 'bulk-old-accepted-quote'), self.user).booking
        self.assertEqual(accepted.price, quote['price'])
        self.assertEqual(accepted.total, quote['price']['total'])
        self.assertEqual(accepted.rooms.get().price, quote['room_lines'][0]['price'])
        booked.refresh_from_db()
        self.assertEqual(booked.price, booked_quote['price'])
        self.assertEqual(booked.total, booked_quote['price']['total'])

    def test_legacy_remaining_stock_with_old_booking_and_active_hold_is_not_rebased(self):
        self.room.total_rooms = 6
        self.room.save(update_fields=['total_rooms'])
        RoomAvailability.objects.filter(room_type=self.room).update(
            total_rooms=None, available_rooms=4, blocked_rooms=1, version=23)
        legacy = Booking.objects.create(user=self.other, hotel=self.hotel, booking_id='bulk-legacy-booking',
            hotel_name=self.hotel.name, check_in=self.selection['check_in'], check_out=self.selection['check_out'],
            status=Booking.STATUS_CONFIRMED, total=456000, price={'legacy_total': 456000})
        BookingRoom.objects.create(booking=legacy, room_type=self.room, room_type_name=self.room.name,
                                   quantity=2, price=114000)
        service = BookingService()
        quoted = service.create_quote(self.selection, self.user)
        service.create_room_hold({'quote_id': quoted['quote_id']}, self.user)
        before = self.snapshots()
        stock = self.stock()
        old_calendar = self.inventory.calendar(self.hotel, self.start, self.start + timedelta(days=2))
        self.assertEqual([day['available_rooms'] for day in old_calendar[self.room.pk]], [3, 3])
        self.assertEqual(self.edit().status_code, 200)
        self.assertEqual(self.snapshots(), before)
        for original, current in zip(stock, self.stock()):
            expected = {**original, 'price': self.payload['nightly_rate']} if original['date'] < self.start + timedelta(days=2) else original
            self.assertEqual(current, expected)
        new_calendar = self.inventory.calendar(self.hotel, self.start, self.start + timedelta(days=2))
        for old_day, new_day in zip(old_calendar[self.room.pk], new_calendar[self.room.pk]):
            self.assertEqual(new_day, {**old_day, 'nightly_rate': self.payload['nightly_rate']})
        fresh = service.create_quote(self.selection, self.other)
        self.assertEqual(fresh['price']['subtotal'], self.payload['nightly_rate'] * 2)


class ConcurrentBulkRoomPriceTests(TransactionTestCase):
    @skipUnlessDBFeature('has_select_for_update')
    def test_bulk_prices_wait_for_hotel_lock_and_preserve_committed_stock(self):
        _, _, vendor, hotel, room, _, selection = fixtures()
        start = date.fromisoformat(selection['check_in'])
        payload = {'room_type_id': room.pk, 'start_date': start.isoformat(), 'end_date': start.isoformat(),
                   'weekdays': [start.weekday()], 'nightly_rate': 765432}
        locked, release, started = Event(), Event(), Event()

        def allocate():
            try:
                with transaction.atomic():
                    InventoryService().lock_hotel(hotel.pk, approved=False)
                    RoomAvailability.objects.filter(room_type_id=room.pk, date=start).update(
                        total_rooms=8, available_rooms=5, blocked_rooms=3, version=21)
                    locked.set()
                    if not release.wait(timeout=15):
                        raise RuntimeError('Stock mutation was not released.')
            finally:
                connections.close_all()

        def update():
            try:
                started.set()
                return InventoryService().update_prices(hotel.pk, payload, owner_id=vendor.pk)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            allocation = pool.submit(allocate)
            try:
                self.assertTrue(locked.wait(timeout=15))
                updating = pool.submit(update)
                self.assertTrue(started.wait(timeout=15))
                with self.assertRaises(FutureTimeoutError):
                    updating.result(timeout=0.5)
            finally:
                release.set()
            allocation.result(timeout=15)
            self.assertEqual(updating.result(timeout=15)['updated_days'], 1)
        override = RoomAvailability.objects.get(room_type=room, date=start)
        self.assertEqual((override.price, override.total_rooms, override.available_rooms, override.blocked_rooms, override.version),
                         (765432, 8, 5, 3, 21))
