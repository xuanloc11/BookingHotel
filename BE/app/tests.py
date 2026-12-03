from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import json
import unicodedata
from threading import Barrier
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlparse

from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core import mail
from django.db import IntegrityError, connections, transaction
from django.test import Client, TestCase, TransactionTestCase, skipUnlessDBFeature
from django.utils import timezone
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode

from app.models import Booking, BookingQuote, BookingRoom, BookingStatusHistory, Hotel, NotificationOutbox, Profile, Promotion, Review, RoomAvailability, RoomHold, RoomHoldLine, RoomType, Transaction, WithdrawalRequest
from app.services.auth_service import AuthService
from app.services.booking_service import BookingService
from app.services.errors import BookingError
from app.services.inventory_service import InventoryService
from app.services.notification_service import deliver_pending

User = get_user_model()
PASSWORD = 'A-long-Hotel-password-238!'


def fixtures():
    user = User.objects.create_user(username='guest@example.com', email='guest@example.com', password=PASSWORD)
    other = User.objects.create_user(username='other@example.com', email='other@example.com', password=PASSWORD)
    vendor = User.objects.create_user(username='vendor@example.com', email='vendor@example.com', password=PASSWORD)
    Profile.objects.create(user=user, full_name='Khách thử')
    Profile.objects.create(user=other, full_name='Khách khác')
    Profile.objects.create(user=vendor, full_name='Chủ khách sạn', role=Profile.ROLE_VENDOR)
    hotel = Hotel.objects.create(owner=vendor, name='Khách sạn thử', slug='khach-san-thu', address='Hà Nội', status=Hotel.STATUS_APPROVED)
    room = RoomType.objects.create(hotel=hotel, name='Deluxe', base_price=500000, capacity=2, total_rooms=1)
    second = RoomType.objects.create(hotel=hotel, name='Family', base_price=800000, capacity=4, total_rooms=2)
    start = timezone.localdate() + timedelta(days=2)
    for offset in range(3):
        RoomAvailability.objects.create(room_type=room, date=start + timedelta(days=offset), price=500000, available_rooms=1, total_rooms=1)
    selection = {'hotel_id': hotel.id, 'check_in': start.isoformat(), 'check_out': (start + timedelta(days=2)).isoformat(),
                 'guests': {'adults': 2, 'children': 0, 'rooms': 1}, 'room_selections': [{'room_type_id': room.id, 'quantity': 1}]}
    return user, other, vendor, hotel, room, second, selection


def booking_request(hold, key='request-001'):
    return {'quote_id': hold['quote_id'], 'hold_id': hold['hold_id'], 'idempotency_key': key,
            'customer': {'first_name': 'An', 'last_name': 'Nguyễn', 'email': 'guest@example.com', 'phone': '0901234567',
                         'country': 'Việt Nam', 'special_requests': ''}, 'payment': {'method': 'pay_at_hotel', 'provider': 'manual'}}


class HotelSearchTests(TestCase):
    def setUp(self):
        _, _, _, self.hotel, _, _, self.selection = fixtures()
        Hotel.objects.filter(pk=self.hotel.pk).update(
            province='Đà Nẵng', address='Bãi biển Mỹ Khê', price_per_night=350000, stars=4,
            rating=4.2, reviews_count=25, amenities=['WiFi', 'Swimming pool'],
        )
        self.hotel.refresh_from_db()
        self.hotel_b = Hotel.objects.create(
            name='Khách sạn B', slug='khach-san-b', province='Đà Nẵng', address='Sơn Trà',
            price_per_night=400000, stars=5, rating=4.8, reviews_count=10, amenities=['WiFi'],
            status=Hotel.STATUS_APPROVED,
        )
        self.hotel_c = Hotel.objects.create(
            name='Khách sạn C', slug='khach-san-c', province='Đà Nẵng', address='Ngũ Hành Sơn',
            price_per_night=500000, stars=4, rating=4.0, reviews_count=7, amenities=['WiFi', 'Pool'],
            status=Hotel.STATUS_APPROVED,
        )
        Hotel.objects.create(
            name='Khách sạn chờ duyệt', slug='khach-san-cho-duyet', province='Đà Nẵng', address='Hải Châu',
            price_per_night=300000, stars=5, rating=5.0, reviews_count=2, amenities=['WiFi'],
            status=Hotel.STATUS_PENDING,
        )

    def test_hotel_search_filters_sorts_and_paginates(self):
        response = self.client.get('/api/hotels/', {
            'location': 'Đà Nẵng', 'priceMin': 350000, 'priceMax': 500000, 'stars': 4,
            'starRating': 4, 'sortBy': 'price_asc', 'page': 1, 'pageSize': 2,
        })

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual([hotel['id'] for hotel in payload['results']], [self.hotel.id, self.hotel_b.id])
        self.assertEqual(payload['pagination'], {'page': 1, 'page_size': 2, 'total': 3, 'total_pages': 2})
        self.assertEqual(payload['amenities'], ['Pool', 'Swimming pool', 'WiFi'])

        second_page = self.client.get('/api/hotels/', {
            'location': 'Đà Nẵng', 'priceMin': 350000, 'priceMax': 500000, 'stars': 4,
            'starRating': 4, 'sortBy': 'price_asc', 'page': 2, 'pageSize': 2,
        }).json()
        self.assertEqual([hotel['id'] for hotel in second_page['results']], [self.hotel_c.id])

    def test_amenity_search_keeps_case_insensitive_partial_matching(self):
        response = self.client.get('/api/hotels/', {'amenities': 'pool', 'sortBy': 'price_asc'})

        self.assertEqual(response.status_code, 200)
        self.assertEqual([hotel['id'] for hotel in response.json()['results']], [self.hotel.id, self.hotel_c.id])
        self.assertEqual(response.json()['amenities'], ['Pool', 'Swimming pool', 'WiFi'])

        empty_search = self.client.get('/api/hotels/', {'location': 'Không có khách sạn'}).json()
        self.assertEqual(empty_search['results'], [])
        self.assertEqual(empty_search['amenities'], ['Pool', 'Swimming pool', 'WiFi'])

    def test_location_search_matches_combined_province_and_address(self):
        response = self.client.get('/api/hotels/', {'location': 'Đà Nẵng Sơn Trà'})

        self.assertEqual(response.status_code, 200)
        self.assertEqual([hotel['id'] for hotel in response.json()['results']], [self.hotel_b.id])

    def test_vietnamese_location_and_amenity_search_ignores_case_on_sqlite(self):
        Hotel.objects.filter(pk=self.hotel_b.pk).update(amenities=['Bể bơi', 'WiFi'])
        response = self.client.get('/api/hotels/', {
            'location': 'đà nẵng sơn trà', 'amenities': 'BỂ BƠI', 'page': 1, 'pageSize': 1,
        })

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual([hotel['id'] for hotel in payload['results']], [self.hotel_b.id])
        self.assertEqual(payload['pagination'], {'page': 1, 'page_size': 1, 'total': 1, 'total_pages': 1})

    def test_vietnamese_location_search_matches_canonically_equivalent_text(self):
        response = self.client.get('/api/hotels/', {
            'location': unicodedata.normalize('NFD', 'Đà Nẵng Sơn Trà'),
        })

        self.assertEqual(response.status_code, 200)
        self.assertEqual([hotel['id'] for hotel in response.json()['results']], [self.hotel_b.id])

    def test_vietnamese_location_matching_precedes_availability_pagination(self):
        Hotel.objects.create(
            name='Khách sạn không có tồn kho', slug='khach-san-khong-ton-kho',
            province='Đà Nẵng', address='Sơn Trà', price_per_night=300000,
            stars=4, rating=4.9, reviews_count=30, amenities=['WiFi'],
            status=Hotel.STATUS_APPROVED,
        )
        response = self.client.get('/api/hotels/', {
            'location': 'đà nẵng', 'checkIn': self.selection['check_in'],
            'checkOut': self.selection['check_out'], 'rooms': 1, 'page': 1, 'pageSize': 1,
        })

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual([hotel['id'] for hotel in payload['results']], [self.hotel.id])
        self.assertEqual(payload['pagination']['total'], 1)

    def test_availability_is_applied_before_pagination_total(self):
        Hotel.objects.create(
            name='Khách sạn chưa có tồn', slug='khach-san-chua-co-ton', province='Đà Nẵng',
            address='Hải Châu', price_per_night=250000, stars=4, rating=4.3,
            status=Hotel.STATUS_APPROVED,
        )
        start = self.selection['check_in']
        end = self.selection['check_out']

        response = self.client.get('/api/hotels/', {
            'checkIn': start, 'checkOut': end, 'rooms': 1, 'page': 1, 'pageSize': 1,
        })

        self.assertEqual(response.status_code, 200)
        self.assertEqual([hotel['id'] for hotel in response.json()['results']], [self.hotel.id])
        self.assertEqual(response.json()['pagination']['total'], 1)
        self.assertEqual(response.json()['amenities'], ['Pool', 'Swimming pool', 'WiFi'])

    def test_invalid_page_parameters_return_a_client_error(self):
        for query in ({'page': 0}, {'pageSize': 101}):
            with self.subTest(query=query):
                self.assertEqual(self.client.get('/api/hotels/', query).status_code, 400)


class VendorPromotionTests(TestCase):
    def setUp(self):
        _, _, self.vendor, self.hotel, _, _, _ = fixtures()
        self.client.force_login(self.vendor)
        start_date = timezone.localdate() + timedelta(days=1)
        self.payload = {
            'code': 'summer-20',
            'name': 'Ưu đãi mùa hè',
            'discount_type': 'percentage',
            'discount_value': 20,
            'start_date': start_date.isoformat(),
            'end_date': (start_date + timedelta(days=14)).isoformat(),
            'is_active': True,
        }

    def post_promotion(self, payload=None):
        return self.client.post('/api/vendor/promotions/', json.dumps(payload or self.payload),
                                content_type='application/json')

    def test_vendor_can_create_list_and_delete_promotion(self):
        created = self.post_promotion({**self.payload, 'code': '  summer-20  '})

        self.assertEqual(created.status_code, 200)
        promotion_id = created.json()['id']
        listed = self.client.get('/api/vendor/promotions/').json()['promotions']
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]['code'], 'SUMMER-20')
        self.assertEqual(listed[0]['discount_value'], 20)

        deleted = self.client.delete(f'/api/vendor/promotions/{promotion_id}/')
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(self.client.get('/api/vendor/promotions/').json()['promotions'], [])

    def test_promotion_create_validates_fields_and_duplicate_codes(self):
        invalid_payloads = [
            {**self.payload, 'code': 'bad code'},
            {**self.payload, 'code': 'ßummer20'},
            {**self.payload, 'name': ' '},
            {**self.payload, 'discount_type': ['percentage']},
            {**self.payload, 'discount_value': 101},
            {**self.payload, 'start_date': '2026-02-30'},
            {**self.payload, 'end_date': (timezone.localdate() - timedelta(days=1)).isoformat()},
            {**self.payload, 'is_active': 'false'},
        ]
        for payload in invalid_payloads:
            with self.subTest(payload=payload):
                self.assertEqual(self.post_promotion(payload).status_code, 400)

        self.assertEqual(self.post_promotion().status_code, 200)
        duplicate = self.post_promotion({**self.payload, 'code': 'SUMMER-20'})
        self.assertEqual(duplicate.status_code, 400)

    def test_database_rejects_duplicate_promotion_codes(self):
        self.assertEqual(self.post_promotion().status_code, 200)

        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                Promotion.objects.create(
                    hotel=self.hotel,
                    code='SUMMER-20',
                    name='Ưu đãi trùng',
                    discount_type=Promotion.TYPE_PERCENTAGE,
                    discount_value=10,
                    start_date=timezone.localdate(),
                    end_date=timezone.localdate(),
                )

    def test_integrity_error_from_concurrent_duplicate_is_a_validation_error(self):
        original_filter = Promotion.objects.filter
        duplicate_checks = 0

        def simulate_concurrent_winner(*args, **kwargs):
            nonlocal duplicate_checks
            if kwargs.get('code__iexact') == 'SUMMER-20':
                duplicate_checks += 1
                return Mock(exists=Mock(return_value=duplicate_checks > 1))
            return original_filter(*args, **kwargs)

        with patch.object(Promotion.objects, 'filter', side_effect=simulate_concurrent_winner):
            with patch.object(Promotion.objects, 'create', side_effect=IntegrityError):
                response = self.post_promotion()

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['fields']['code'], 'Hãy chọn một mã khác.')

    def test_vendor_cannot_delete_another_hotels_promotion(self):
        created = self.post_promotion()
        promotion_id = created.json()['id']
        other_vendor = User.objects.create_user(
            username='another-vendor@example.com', email='another-vendor@example.com', password=PASSWORD)
        Profile.objects.create(user=other_vendor, full_name='Chủ khách sạn khác', role=Profile.ROLE_VENDOR)
        Hotel.objects.create(owner=other_vendor, name='Khách sạn khác', slug='khach-san-khac',
                             address='Đà Nẵng', status=Hotel.STATUS_APPROVED)
        self.client.force_login(other_vendor)
        self.assertEqual(self.client.delete(f'/api/vendor/promotions/{promotion_id}/').status_code, 404)


class BookingTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, self.second, self.selection = fixtures()
        self.service = BookingService()
        self.client.force_login(self.user)

    def post(self, path, payload, **headers):
        return self.client.post(path, data=json.dumps(payload), content_type='application/json', **headers)

    def hold(self, user=None):
        user = user or self.user
        quote = self.service.create_quote(self.selection, user)
        return self.service.create_room_hold({'quote_id': quote['quote_id']}, user)

    def book(self):
        return self.service.create_booking(booking_request(self.hold()), self.user).booking

    def remaining(self, room=None):
        start = timezone.localdate() + timedelta(days=2)
        return InventoryService().calendar(self.hotel, start, start + timedelta(days=2))[(room or self.room).id][0]['available_rooms']

    def test_server_quote_and_booking_keep_exact_price_after_rate_change(self):
        hold = self.hold()
        self.assertEqual(hold['price']['subtotal'], 1000000)
        self.assertEqual(hold['price']['total'], 1100000)
        RoomAvailability.objects.filter(room_type=self.room).update(price=900000)
        result = self.service.create_booking(booking_request(hold), self.user)
        self.assertEqual(result.booking.total, 1100000)
        self.assertEqual(result.booking.price, hold['price'])
        self.assertEqual(NotificationOutbox.objects.get().context['total'], 1100000)
        self.assertEqual(self.remaining(), 0)

    def test_hold_only_consumes_its_selected_type(self):
        hold = self.hold()
        self.assertEqual(self.remaining(), 0)
        self.assertEqual(self.remaining(self.second), 2)
        again = self.service.create_room_hold({'quote_id': hold['quote_id']}, self.user)
        self.assertEqual(again['hold_id'], hold['hold_id'])
        self.assertEqual(again['expires_at'], hold['expires_at'])
        self.assertEqual(RoomHoldLine.objects.count(), 1)

    def test_last_room_cannot_be_held_by_second_user(self):
        second_quote = self.service.create_quote(self.selection, self.other)
        self.hold()
        with self.assertRaises(BookingError) as raised:
            self.service.create_room_hold({'quote_id': second_quote['quote_id']}, self.other)
        self.assertEqual(raised.exception.code, 'rooms_unavailable')
        self.assertEqual(RoomHold.objects.filter(is_active=True).count(), 1)

    def test_expired_hold_releases_without_cleanup_worker(self):
        hold = self.hold()
        RoomHold.objects.filter(hold_id=hold['hold_id']).update(expires_at=timezone.now() - timedelta(seconds=1))
        self.assertEqual(self.remaining(), 1)
        response = self.post('/api/bookings/', booking_request(hold))
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()['code'], 'hold_expired')
        self.assertEqual(Booking.objects.count(), 0)

    def test_foreign_quote_and_hold_cannot_be_consumed_or_released(self):
        hold = self.hold()
        self.client.force_login(self.other)
        self.assertEqual(self.post('/api/holds/', {'quote_id': hold['quote_id']}).status_code, 404)
        self.assertEqual(self.post('/api/bookings/', booking_request(hold)).status_code, 404)
        self.assertEqual(self.client.delete(f'/api/holds/{hold["hold_id"]}/').status_code, 404)
        self.assertTrue(RoomHold.objects.get().is_active)

    def test_idempotent_retries_return_same_booking_even_after_expiration(self):
        hold = self.hold()
        payload = booking_request(hold)
        first = self.post('/api/bookings/', payload)
        self.assertEqual(first.status_code, 201)
        BookingQuote.objects.update(expires_at=timezone.now() - timedelta(days=1))
        second = self.post('/api/bookings/', payload)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(first.json()['booking_id'], second.json()['booking_id'])
        self.assertEqual(Booking.objects.count(), 1)
        self.assertEqual(BookingStatusHistory.objects.count(), 1)
        self.assertEqual(NotificationOutbox.objects.count(), 1)

    def test_reusing_idempotency_key_with_changed_payload_fails(self):
        payload = booking_request(self.hold())
        self.post('/api/bookings/', payload)
        payload['customer']['first_name'] = 'Tên khác'
        result = self.post('/api/bookings/', payload)
        self.assertEqual(result.status_code, 409)
        self.assertEqual(result.json()['code'], 'idempotency_conflict')
        self.assertEqual(Booking.objects.count(), 1)

    def test_invalid_api_selection_is_rejected_without_writes(self):
        cases = [
            {'check_in': '2026-02-30'}, {'check_out': self.selection['check_in']},
            {'guests': {'adults': 3, 'children': 0, 'rooms': 1}},
            {'guests': {'adults': 2, 'children': 0, 'rooms': 2}},
            {'room_selections': [{'room_type_id': self.room.id, 'quantity': -1}]},
            {'room_selections': [{'room_type_id': self.room.id, 'quantity': True}]},
            {'room_selections': [{'room_type_id': self.room.id, 'quantity': 1.5}]},
            {'room_selections': []}, {'room_selections': [{'room_type_id': 99999, 'quantity': 1}]},
        ]
        for change in cases:
            with self.subTest(change=change):
                self.assertEqual(self.post('/api/quotes/', {**self.selection, **change}).status_code, 400)
        self.assertEqual(BookingQuote.objects.count(), 0)
        self.assertEqual(RoomHold.objects.count(), 0)

    def test_bad_json_and_non_object_are_clear_client_errors(self):
        for body in ['{', '[]', 'null', '"text"']:
            self.assertEqual(self.client.post('/api/quotes/', body, content_type='application/json').status_code, 400)

    def test_client_cannot_supply_unimplemented_payment_or_missing_customer(self):
        payload = booking_request(self.hold())
        payload['payment'] = {'method': 'card', 'provider': 'stripe'}
        self.assertEqual(self.post('/api/bookings/', payload).json()['code'], 'payment_method_unavailable')
        payload['payment'] = {'method': 'pay_at_hotel'}
        payload['customer'] = {}
        self.assertEqual(self.post('/api/bookings/', payload).status_code, 400)
        self.assertEqual(Booking.objects.count(), 0)
        self.assertTrue(RoomHold.objects.get().is_active)

    def test_cancellation_restores_rooms_and_terminal_status_stays_terminal(self):
        booking = self.book()
        response = self.post(f'/api/bookings/{booking.booking_id}/cancel/', {})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.remaining(), 1)
        self.assertEqual(BookingStatusHistory.objects.count(), 2)
        self.post(f'/api/bookings/{booking.booking_id}/cancel/', {})
        self.assertEqual(BookingStatusHistory.objects.count(), 2)
        with self.assertRaises(BookingError):
            self.service.transition(booking.booking_id, self.vendor, Booking.STATUS_CONFIRMED)

    def test_completed_customer_can_review_once_and_hotel_rating_is_recalculated(self):
        booking = self.book()
        before_stay = self.post(f'/api/bookings/{booking.booking_id}/review/', {'rating': 5, 'content': 'Quá sớm'})
        self.assertEqual(before_stay.status_code, 409)
        self.assertEqual(before_stay.json()['code'], 'review_not_allowed')
        booking.check_in = (timezone.localdate() - timedelta(days=3)).isoformat()
        booking.check_out = (timezone.localdate() - timedelta(days=1)).isoformat()
        booking.save(update_fields=['check_in', 'check_out'])
        self.service.transition(booking.booking_id, self.vendor, Booking.STATUS_CONFIRMED)
        self.service.transition(booking.booking_id, self.vendor, Booking.STATUS_COMPLETED)

        response = self.post(f'/api/bookings/{booking.booking_id}/review/', {'rating': 5, 'content': 'Phòng sạch và dịch vụ tốt.'})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()['rating'], 5)
        self.assertEqual(Review.objects.filter(booking=booking).count(), 1)
        self.hotel.refresh_from_db()
        self.assertEqual(self.hotel.rating, 5)
        self.assertEqual(self.hotel.reviews_count, 1)

        duplicate = self.post(f'/api/bookings/{booking.booking_id}/review/', {'rating': 4, 'content': 'Gửi lại'})
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.json()['code'], 'review_exists')
        detail = self.client.get(f'/api/bookings/{booking.booking_id}/').json()
        self.assertEqual(detail['review']['content'], 'Phòng sạch và dịch vụ tốt.')

    def test_other_users_and_vendors_cannot_read_or_change_booking(self):
        booking = self.book()
        self.client.force_login(self.other)
        self.assertEqual(self.client.get(f'/api/bookings/{booking.booking_id}/').status_code, 404)
        self.assertEqual(self.post(f'/api/bookings/{booking.booking_id}/cancel/', {}).status_code, 404)
        self.assertEqual(self.post(f'/api/bookings/{booking.booking_id}/review/', {'rating': 5, 'content': 'Không được phép'}).status_code, 404)
        with self.assertRaises(BookingError):
            self.service.transition(booking.booking_id, self.other, Booking.STATUS_CANCELLED)
        booking.refresh_from_db()
        self.assertEqual(booking.status, Booking.STATUS_PENDING)

    def test_vendor_cannot_complete_a_future_stay(self):
        booking = self.book()
        self.service.transition(booking.booking_id, self.vendor, Booking.STATUS_CONFIRMED)
        with self.assertRaises(BookingError) as raised:
            self.service.transition(booking.booking_id, self.vendor, Booking.STATUS_COMPLETED)
        self.assertEqual(raised.exception.code, 'stay_not_completed')
        self.assertEqual(Transaction.objects.count(), 0)

    def test_inventory_reduction_below_held_rooms_fails(self):
        self.hold()
        payload = {'room_type_id': self.room.id, 'date': self.selection['check_in'], 'total_rooms': 0, 'nightly_rate': 500000}
        with self.assertRaises(BookingError):
            InventoryService().update_day(self.hotel.id, payload)

    def test_legacy_remaining_stock_is_not_deducted_twice(self):
        self.room.total_rooms = 3
        self.room.save()
        RoomAvailability.objects.update(available_rooms=1, total_rooms=None)
        booking = Booking.objects.create(booking_id='BK-LEGACY', hotel=self.hotel, hotel_name=self.hotel.name,
            check_in=self.selection['check_in'], check_out=self.selection['check_out'], guests={'rooms': 2})
        BookingRoom.objects.create(booking=booking, room_type=self.room, room_type_name=self.room.name, quantity=2)
        self.assertEqual(self.remaining(), 1)
        new_booking = self.book()
        self.assertEqual(self.remaining(), 0)
        self.service.cancel_booking(new_booking.booking_id, self.user)
        self.assertEqual(self.remaining(), 1)

    def test_cancelling_legacy_booking_restores_its_stored_remaining_rooms_once(self):
        RoomAvailability.objects.update(available_rooms=0, total_rooms=None)
        booking = Booking.objects.create(booking_id='BK-LEGACY-CANCEL', user=self.user, hotel=self.hotel, hotel_name=self.hotel.name,
            check_in=self.selection['check_in'], check_out=self.selection['check_out'], guests={'rooms': 1},
            customer={'email': self.user.email})
        BookingRoom.objects.create(booking=booking, room_type=self.room, room_type_name=self.room.name, quantity=1)
        self.assertEqual(self.remaining(), 0)
        self.service.cancel_booking(booking.booking_id, self.user)
        self.service.cancel_booking(booking.booking_id, self.user)
        self.assertEqual(self.remaining(), 1)

    def test_currency_and_language_headers_do_not_change_api_money_or_enums(self):
        booking = self.book()
        result = self.client.get(f'/api/bookings/{booking.booking_id}/', HTTP_X_CURRENCY='USD', HTTP_ACCEPT_LANGUAGE='vi').json()
        self.assertEqual(result['currency'], 'VND')
        self.assertEqual(result['total'], 1100000)
        self.assertEqual(result['status'], 'pending')
        self.assertEqual(result['price']['nights'], 2)

    def test_payout_actions_cannot_create_money_for_pay_at_hotel(self):
        self.client.force_login(self.vendor)
        result = self.post('/api/vendor/withdrawals/', {'amount': 1})
        self.assertEqual(result.status_code, 403)
        self.assertEqual(WithdrawalRequest.objects.count(), 0)
        self.assertEqual(self.client.get('/api/vendor/finance/').json()['available_balance'], 0)

    def test_outbox_is_committed_with_booking_and_retries_failures(self):
        with self.assertRaises(RuntimeError):
            with transaction.atomic():
                self.book()
                raise RuntimeError('rollback')
        self.assertEqual(Booking.objects.count(), 0)
        self.assertEqual(NotificationOutbox.objects.count(), 0)
        self.book()
        with patch('app.services.notification_service.send_mail', side_effect=RuntimeError('provider unavailable')):
            self.assertEqual(deliver_pending(), (0, 1))
        notification = NotificationOutbox.objects.get()
        self.assertIsNone(notification.sent_at)
        self.assertEqual(notification.last_error, 'RuntimeError')
        NotificationOutbox.objects.update(available_at=timezone.now() - timedelta(seconds=1))
        self.assertEqual(deliver_pending(), (1, 0))
        self.assertEqual(deliver_pending(), (0, 0))
        self.assertEqual(len(mail.outbox), 1)

    def test_vendor_cannot_edit_another_property_inventory(self):
        Profile.objects.filter(user=self.other).update(role=Profile.ROLE_VENDOR)
        Hotel.objects.create(owner=self.other, name='Khách sạn khác', address='Đà Nẵng', status=Hotel.STATUS_APPROVED)
        self.client.force_login(self.other)
        result = self.client.put('/api/vendor/inventory/', json.dumps({
            'room_type_id': self.room.id, 'date': self.selection['check_in'], 'total_rooms': 5, 'nightly_rate': 1,
        }), content_type='application/json')
        self.assertEqual(result.status_code, 404)
        self.assertEqual(RoomAvailability.objects.filter(room_type=self.room).first().price, 500000)

    def test_admin_transitions_keep_history_and_release_stock(self):
        booking = self.book()
        Profile.objects.filter(user=self.vendor).update(role=Profile.ROLE_ADMIN)
        self.client.force_login(self.vendor)
        path = f'/api/system-admin/bookings/{booking.booking_id}/status/'
        self.assertEqual(self.client.put(path, json.dumps({'status': 'relocated'}), content_type='application/json').status_code, 409)
        self.service.transition(booking.booking_id, self.vendor, Booking.STATUS_CONFIRMED)
        self.assertEqual(self.client.put(path, json.dumps({'status': 'relocated'}), content_type='application/json').status_code, 200)
        self.assertEqual(self.remaining(), 1)
        self.assertEqual(BookingStatusHistory.objects.count(), 3)

    def test_disabling_a_user_preserves_booking_history(self):
        booking = self.book()
        Profile.objects.filter(user=self.vendor).update(role=Profile.ROLE_ADMIN)
        self.client.force_login(self.vendor)
        self.assertEqual(self.client.delete(f'/api/system-admin/users/{self.user.id}/').status_code, 200)
        self.user.refresh_from_db()
        booking.refresh_from_db()
        self.assertFalse(self.user.is_active)
        self.assertEqual(booking.user_id, self.user.id)


class AuthenticationTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, self.second, self.selection = fixtures()

    def post(self, path, payload, client=None, **headers):
        return (client or self.client).post(path, json.dumps(payload), content_type='application/json', **headers)

    def test_cookie_session_is_httponly_and_no_tokens_are_returned(self):
        response = self.post('/api/auth/login/', {'email': self.user.email, 'password': PASSWORD})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn('tokens', response.json())
        self.assertTrue(response.cookies['sessionid']['httponly'])
        self.assertEqual(self.client.get('/api/users/me/').status_code, 200)

    def test_anonymous_checkout_is_rejected(self):
        self.assertEqual(self.post('/api/quotes/', self.selection).status_code, 401)
        self.assertEqual(self.post('/api/holds/', {}).status_code, 401)

    def test_csrf_is_required_even_with_an_authenticated_session(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.user)
        self.assertEqual(self.post('/api/quotes/', self.selection, client).status_code, 403)
        token = client.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.post('/api/quotes/', self.selection, client, HTTP_X_CSRFTOKEN=token).status_code, 201)
        self.assertEqual(self.post('/api/auth/logout/', {}, client).status_code, 403)
        self.assertEqual(self.post('/api/auth/logout/', {}, client, HTTP_X_CSRFTOKEN=token).status_code, 204)
        self.assertEqual(client.get('/api/users/me/').status_code, 401)

    def test_registration_validates_password_and_verification_is_one_time(self):
        payload = {'full_name': 'Khách mới', 'email': 'new@example.com', 'password': '12345678', 'password_confirm': '12345678'}
        self.assertEqual(self.post('/api/auth/register/', payload).status_code, 400)
        payload.update(password=PASSWORD, password_confirm=PASSWORD)
        self.assertEqual(self.post('/api/auth/register/', payload).status_code, 201)
        user = User.objects.get(username=payload['email'])
        self.assertFalse(user.is_active)
        query = parse_qs(urlparse(NotificationOutbox.objects.get().context['link']).query)
        verification = {'uid': query['uid'][0], 'token': query['token'][0]}
        self.assertEqual(self.post('/api/auth/verify-email/', verification).status_code, 200)
        user.refresh_from_db()
        self.assertTrue(user.is_active)
        user.is_active = False
        user.save()
        self.assertEqual(self.post('/api/auth/verify-email/', verification).status_code, 400)
        user.refresh_from_db()
        self.assertFalse(user.is_active)

    def test_password_reset_invalidates_existing_session(self):
        self.client.force_login(self.user)
        token = default_token_generator.make_token(self.user)
        result = self.post('/api/auth/reset-password-confirm/', {
            'uid': urlsafe_base64_encode(force_bytes(self.user.pk)), 'token': token, 'new_password': 'Another-long-password-293!'}, Client())
        self.assertEqual(result.status_code, 200)
        self.assertEqual(self.client.get('/api/users/me/').status_code, 401)

    def test_email_change_requires_confirmation_at_new_address(self):
        self.client.force_login(self.user)
        result = self.client.patch('/api/users/me/', json.dumps({'email': 'changed@example.com'}), content_type='application/json')
        self.assertEqual(result.status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual(self.user.email, 'guest@example.com')
        notification = NotificationOutbox.objects.get()
        self.assertEqual(notification.recipient, 'changed@example.com')
        query = parse_qs(urlparse(notification.context['link']).query)
        self.assertEqual(self.post('/api/auth/verify-email/', {'uid': query['uid'][0], 'token': query['token'][0]}).status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, 'changed@example.com')

    def test_rate_limit_is_shared_by_database(self):
        for _ in range(10):
            self.assertEqual(self.post('/api/auth/login/', {'email': self.user.email, 'password': 'wrong'}).status_code, 401)
        self.assertEqual(self.post('/api/auth/login/', {'email': self.user.email, 'password': PASSWORD}).status_code, 429)


class ConcurrentBookingTests(TransactionTestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, self.room, self.second, self.selection = fixtures()

    @skipUnlessDBFeature('has_select_for_update')
    def test_twenty_customers_competing_for_the_last_room(self):
        quotes = []
        for index in range(20):
            user = User.objects.create_user(username=f'concurrent-{index}@example.com', email=f'concurrent-{index}@example.com')
            quotes.append((user.pk, BookingService().create_quote(self.selection, user)['quote_id']))
        barrier = Barrier(20)

        def reserve(item):
            try:
                user = User.objects.get(pk=item[0])
                barrier.wait(timeout=15)
                BookingService().create_room_hold({'quote_id': item[1]}, user)
                return 'reserved'
            except BookingError as error:
                return error.code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=20) as pool:
            results = list(pool.map(reserve, quotes))
        self.assertEqual(results.count('reserved'), 1, results)
        self.assertEqual(results.count('rooms_unavailable'), 19, results)
        self.assertEqual(RoomHoldLine.objects.count(), 1)

    @skipUnlessDBFeature('has_select_for_update')
    def test_twenty_retries_create_one_booking_and_one_notification(self):
        service = BookingService()
        quote = service.create_quote(self.selection, self.user)
        hold = service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        payload = booking_request(hold)
        user_id = self.user.pk
        barrier = Barrier(20)

        def submit(_):
            try:
                user = User.objects.get(pk=user_id)
                barrier.wait(timeout=15)
                return BookingService().create_booking(payload, user).payload['booking_id']
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=20) as pool:
            results = list(pool.map(submit, range(20)))
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(Booking.objects.count(), 1)
        self.assertEqual(BookingStatusHistory.objects.count(), 1)
        self.assertEqual(NotificationOutbox.objects.count(), 1)
