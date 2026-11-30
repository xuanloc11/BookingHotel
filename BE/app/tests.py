from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import json
from threading import Barrier
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core import mail
from django.db import connections, transaction
from django.test import Client, TestCase, TransactionTestCase, skipUnlessDBFeature
from django.utils import timezone
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode

from app.models import Booking, BookingQuote, BookingRoom, BookingStatusHistory, Hotel, NotificationOutbox, Profile, Review, RoomAvailability, RoomHold, RoomHoldLine, RoomType, Transaction, WithdrawalRequest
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
