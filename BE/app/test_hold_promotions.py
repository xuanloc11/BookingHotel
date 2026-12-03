from copy import deepcopy
from datetime import timedelta
import json

from django.test import Client, TestCase
from django.utils import timezone

from app.models import Booking, BookingQuote, Hotel, NotificationOutbox, Promotion, RoomAvailability, RoomHold
from app.services.booking_service import BookingService
from app.tests import booking_request, fixtures


class HoldPromotionTests(TestCase):
    def setUp(self):
        self.user, self.other, _, self.hotel, self.room, _, self.selection = fixtures()
        self.service = BookingService()
        self.client.force_login(self.user)
        quote = self.service.create_quote(self.selection, self.user)
        self.hold = self.service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        self.path = f'/api/holds/{self.hold["hold_id"]}/'
        self.promotion_path = f'{self.path}promotion/'
        self.promotion = Promotion.objects.create(hotel=self.hotel, code='SAVE20', name='Ưu đãi đặt phòng',
            discount_type=Promotion.TYPE_PERCENTAGE, discount_value=20,
            start_date=timezone.localdate(), end_date=timezone.localdate())

    def apply(self, code='SAVE20', quote_id=None, client=None, **headers):
        return (client or self.client).post(self.promotion_path, json.dumps({
            'quote_id': quote_id or self.hold['quote_id'], 'promotion_code': code,
        }), content_type='application/json', **headers)

    def test_percentage_creates_immutable_snapshot_without_changing_hold_or_inventory(self):
        original = BookingQuote.objects.get(quote_id=self.hold['quote_id'])
        original_price = deepcopy(original.price)
        stored_hold = RoomHold.objects.get(hold_id=self.hold['hold_id'])
        lines = list(stored_hold.lines.values_list('pk', 'room_type_id', 'quantity'))
        stock = list(RoomAvailability.objects.values('pk', 'available_rooms', 'total_rooms', 'price'))

        response = self.apply('  save20  ')
        self.assertEqual(response.status_code, 200)
        result = response.json()
        self.assertNotEqual(result['quote_id'], original.quote_id)
        self.assertEqual(result['hold_id'], self.hold['hold_id'])
        self.assertEqual(result['expires_at'], self.hold['expires_at'])
        self.assertEqual(result['selection'], self.hold['selection'])
        self.assertEqual(result['room_lines'], self.hold['room_lines'])
        self.assertEqual(result['price']['subtotal'], 1000000)
        self.assertEqual(result['price']['discount_amount'], 200000)
        self.assertEqual(result['price']['discounted_subtotal'], 800000)
        self.assertEqual(result['price']['taxes_and_fees'], 80000)
        self.assertEqual(result['price']['total'], 880000)
        self.assertEqual(result['price']['promotion'], {'id': self.promotion.pk, 'code': 'SAVE20',
            'name': self.promotion.name, 'discount_type': 'percentage', 'discount_value': 20})
        original.refresh_from_db()
        self.assertEqual(original.price, original_price)
        updated = BookingQuote.objects.get(quote_id=result['quote_id'])
        self.assertEqual(updated.expires_at, original.expires_at)
        stored_hold.refresh_from_db()
        self.assertEqual(stored_hold.quote_id, updated.pk)
        self.assertEqual(list(stored_hold.lines.values_list('pk', 'room_type_id', 'quantity')), lines)
        self.assertEqual(list(RoomAvailability.objects.values('pk', 'available_rooms', 'total_rooms', 'price')), stock)
        self.assertEqual(RoomHold.objects.filter(is_active=True).count(), 1)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 0)
        # The last room remains reserved, rather than being released or reserved twice.
        calendar = self.service.inventory.ensure_available(self.hotel, self.selection, exclude_hold_id=stored_hold.hold_id)
        self.assertEqual(calendar[self.room.id][0]['available_rooms'], 1)

    def test_fixed_discount_is_capped_at_room_subtotal(self):
        self.promotion.discount_type = Promotion.TYPE_FIXED
        self.promotion.discount_value = 2000000
        self.promotion.save()
        result = self.apply().json()
        self.assertEqual(result['price']['discount_amount'], 1000000)
        self.assertEqual(result['price']['discounted_subtotal'], 0)
        self.assertEqual(result['price']['taxes_and_fees'], 0)
        self.assertEqual(result['price']['total'], 0)

    def test_percentage_and_tax_round_half_up_to_whole_vnd(self):
        self.service.release_hold(self.hold['hold_id'], self.user)
        RoomAvailability.objects.filter(room_type=self.room).update(price=500005)
        quote = self.service.create_quote(self.selection, self.user)
        hold = self.service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        self.promotion.discount_value = 15
        self.promotion.save()
        result = self.service.apply_hold_promotion(hold['hold_id'], {
            'quote_id': hold['quote_id'], 'promotion_code': 'SAVE20',
        }, self.user)
        self.assertEqual(result['price']['subtotal'], 1000010)
        self.assertEqual(result['price']['discount_amount'], 150002)
        self.assertEqual(result['price']['taxes_and_fees'], 85001)
        self.assertEqual(result['price']['total'], 935009)

    def test_replacing_and_removing_codes_reprices_from_base_without_stacking(self):
        first = self.apply().json()
        fixed = Promotion.objects.create(hotel=self.hotel, code='FIXED50', name='Giảm cố định',
            discount_type=Promotion.TYPE_FIXED, discount_value=50000,
            start_date=timezone.localdate(), end_date=timezone.localdate())
        second = self.apply(fixed.code, quote_id=first['quote_id']).json()
        self.assertEqual(second['price']['discount_amount'], 50000)
        self.assertEqual(second['price']['discounted_subtotal'], 950000)
        self.assertEqual(second['price']['total'], 1045000)
        removed_response = self.apply('  ', quote_id=second['quote_id'])
        self.assertEqual(removed_response.status_code, 200)
        removed = removed_response.json()
        self.assertEqual(removed['price']['promotion'], None)
        self.assertEqual(removed['price']['discount_amount'], 0)
        self.assertEqual(removed['price']['discounted_subtotal'], 1000000)
        self.assertEqual(removed['price']['total'], self.hold['price']['total'])
        self.assertEqual(removed['expires_at'], self.hold['expires_at'])
        self.assertEqual(BookingQuote.objects.get(quote_id=first['quote_id']).price, first['price'])

    def test_invalid_codes_do_not_change_quote_or_hold(self):
        for code in ['MISSING', 'bad code', 'ßAVE20', '_SAVE20', 'A' * 51, None, 20, True, [], {}]:
            with self.subTest(code=code):
                response = self.apply(code)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['code'], 'promotion_invalid')
                self.assertIn('promotion_code', response.json()['fields'])
        self.assertEqual(BookingQuote.objects.count(), 1)
        self.assertEqual(RoomHold.objects.get().quote.quote_id, self.hold['quote_id'])

    def test_code_validity_uses_booking_date_and_rejects_inactive_or_out_of_window(self):
        # The code is valid only today while the stay starts in two days.
        result = self.apply()
        self.assertEqual(result.status_code, 200)
        quote_id = result.json()['quote_id']
        today = timezone.localdate()
        for updates in [
            {'start_date': today + timedelta(days=1), 'end_date': today + timedelta(days=2)},
            {'start_date': today - timedelta(days=2), 'end_date': today - timedelta(days=1)},
            {'start_date': today, 'end_date': today, 'is_active': False},
        ]:
            with self.subTest(updates=updates):
                Promotion.objects.filter(pk=self.promotion.pk).update(**updates)
                response = self.apply(quote_id=quote_id)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['code'], 'promotion_invalid')
        self.assertEqual(BookingQuote.objects.count(), 2)

    def test_other_hotels_codes_and_ambiguous_legacy_codes_are_rejected(self):
        hotel = Hotel.objects.create(name='Khách sạn khác', slug='other-promotion-hotel', address='Huế',
                                     status=Hotel.STATUS_APPROVED)
        Promotion.objects.create(hotel=hotel, code='OTHER', name='Mã khách sạn khác',
            discount_type=Promotion.TYPE_PERCENTAGE, discount_value=30,
            start_date=timezone.localdate(), end_date=timezone.localdate())
        self.assertEqual(self.apply('OTHER').json()['code'], 'promotion_invalid')
        Promotion.objects.create(hotel=self.hotel, code='save20', name='Mã cũ khác hoa thường',
            discount_type=Promotion.TYPE_PERCENTAGE, discount_value=50,
            start_date=timezone.localdate(), end_date=timezone.localdate())
        self.assertEqual(self.apply().json()['code'], 'promotion_invalid')
        self.assertEqual(BookingQuote.objects.count(), 1)

    def test_invalid_legacy_discount_type_or_amount_is_a_client_error(self):
        for kind, amount in [('unknown', 20), ('percentage', 0), ('percentage', 101), ('fixed', 0)]:
            with self.subTest(kind=kind, amount=amount):
                Promotion.objects.filter(pk=self.promotion.pk).update(discount_type=kind, discount_value=amount)
                response = self.apply()
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['code'], 'promotion_invalid')
        self.assertEqual(BookingQuote.objects.count(), 1)

    def test_get_hold_returns_current_quote_without_writes_or_extending_expiry(self):
        applied = self.apply().json()
        self.assertEqual(self.client.get(self.path).json(), applied)
        self.assertEqual(BookingQuote.objects.count(), 2)
        self.assertEqual(self.client.get(self.path).json()['expires_at'], self.hold['expires_at'])

    def test_stale_quote_is_rejected_without_overwriting_current_code(self):
        applied = self.apply().json()
        response = self.apply('')
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()['code'], 'quote_changed')
        self.assertEqual(self.client.get(self.path).json(), applied)
        self.assertEqual(BookingQuote.objects.count(), 2)

    def test_endpoints_require_authentication_and_hold_ownership(self):
        self.client.logout()
        self.assertEqual(self.client.get(self.path).status_code, 401)
        self.assertEqual(self.apply().status_code, 401)
        self.client.force_login(self.other)
        self.assertEqual(self.client.get(self.path).status_code, 404)
        self.assertEqual(self.apply().status_code, 404)
        self.assertEqual(BookingQuote.objects.count(), 1)
        self.assertTrue(RoomHold.objects.get().is_active)

    def test_expired_inactive_consumed_holds_and_unapproved_hotels_are_rejected(self):
        stored = RoomHold.objects.get()
        original_expiry = stored.expires_at
        for expired_target in ['hold', 'quote']:
            with self.subTest(expired_target=expired_target):
                model = RoomHold if expired_target == 'hold' else BookingQuote
                model.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
                self.assertEqual(self.client.get(self.path).status_code, 409)
                self.assertEqual(self.apply().status_code, 409)
                model.objects.update(expires_at=original_expiry)
        RoomHold.objects.update(is_active=False)
        self.assertEqual(self.apply().json()['code'], 'hold_expired')
        RoomHold.objects.update(is_active=True)
        Hotel.objects.filter(pk=self.hotel.pk).update(status=Hotel.STATUS_PENDING)
        self.assertEqual(self.apply().status_code, 404)
        Hotel.objects.filter(pk=self.hotel.pk).update(status=Hotel.STATUS_APPROVED)
        self.service.create_booking(booking_request(self.hold), self.user)
        self.assertEqual(self.apply().status_code, 409)
        self.assertEqual(self.client.get(self.path).status_code, 409)
        self.assertEqual(BookingQuote.objects.count(), 1)

    def test_booking_uses_discount_snapshot_after_promotion_deleted_ignoring_client_money(self):
        applied = self.apply().json()
        self.promotion.delete()
        RoomAvailability.objects.filter(room_type=self.room).update(price=900000)
        stale = self.client.post('/api/bookings/', json.dumps(booking_request(self.hold)), content_type='application/json')
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(Booking.objects.count(), 0)
        payload = {**booking_request(applied), 'total': 1, 'discount_amount': 999999999, 'promotion_code': 'FORGED'}
        response = self.client.post('/api/bookings/', json.dumps(payload), content_type='application/json')
        self.assertEqual(response.status_code, 201)
        booking = Booking.objects.get()
        self.assertEqual(booking.total, 880000)
        self.assertEqual(booking.price, applied['price'])
        self.assertEqual(NotificationOutbox.objects.get().context['total'], 880000)
        self.assertFalse(RoomHold.objects.get().is_active)

    def test_usage_counts_new_booking_once_and_is_not_reversed_by_cancellation(self):
        applied = self.apply().json()
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 0)
        payload = booking_request(applied)
        created = self.service.create_booking(payload, self.user)
        self.assertTrue(created.created)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 1)
        self.assertEqual(created.booking.status, Booking.STATUS_PENDING)

        replayed = self.service.create_booking(payload, self.user)
        self.assertFalse(replayed.created)
        self.assertEqual(replayed.booking.pk, created.booking.pk)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 1)

        self.service.cancel_booking(created.booking.booking_id, self.user)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 1)

    def test_promotion_changes_require_csrf_even_with_authenticated_session(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.user)
        self.assertEqual(client.get(self.path).status_code, 200)
        self.assertEqual(self.apply(client=client).status_code, 403)
        token = client.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.apply(client=client, HTTP_X_CSRFTOKEN=token).status_code, 200)
