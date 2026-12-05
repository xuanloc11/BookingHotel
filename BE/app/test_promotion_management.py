from copy import deepcopy
from datetime import timedelta
import json
from unittest.mock import patch

from django.db import IntegrityError
from django.test import Client, TestCase
from django.utils import timezone

from app.models import BookingQuote, Hotel, Profile, Promotion
from app.services.booking_service import BookingService
from app.services.errors import BookingError
from app.tests import booking_request, fixtures


class PromotionManagementTests(TestCase):
    def setUp(self):
        self.user, self.other, self.vendor, self.hotel, _, _, self.selection = fixtures()
        self.client.force_login(self.vendor)
        today = timezone.localdate()
        self.promotion = Promotion.objects.create(
            hotel=self.hotel, code='SAVE20', name='Ưu đãi đặt phòng',
            discount_type=Promotion.TYPE_PERCENTAGE, discount_value=20,
            start_date=today, end_date=today + timedelta(days=14), usage_count=7,
        )
        self.path = f'/api/vendor/promotions/{self.promotion.pk}/'
        self.collection_path = '/api/vendor/promotions/'

    def edit(self, payload, client=None, **headers):
        return (client or self.client).patch(self.path, json.dumps(payload), content_type='application/json', **headers)

    def snapshot(self):
        return Promotion.objects.values().get(pk=self.promotion.pk)

    def applied_hold(self):
        service = BookingService()
        quote = service.create_quote(self.selection, self.user)
        hold = service.create_room_hold({'quote_id': quote['quote_id']}, self.user)
        return service, service.apply_hold_promotion(hold['hold_id'], {
            'quote_id': hold['quote_id'], 'promotion_code': self.promotion.code,
        }, self.user)

    def test_partial_edit_preserves_all_omitted_and_read_only_values(self):
        before = self.snapshot()
        response = self.edit({'name': '  Ưu đãi mới  '})
        self.assertEqual(response.status_code, 200)
        after = self.snapshot()
        self.assertEqual(after, {**before, 'name': 'Ưu đãi mới'})
        payload = response.json()
        self.assertEqual(payload['id'], self.promotion.pk)
        listed = self.client.get(self.collection_path).json()['promotions'][0]
        self.assertEqual(payload['promotion'], listed)
        self.assertEqual(set(payload['promotion']), {'id', 'code', 'name', 'discount_type', 'discount_value',
                                                     'min_nights', 'min_subtotal', 'start_date', 'end_date',
                                                     'stay_start_date', 'stay_end_date',
                                                     'usage_count', 'usage_limit', 'per_user_limit', 'guest_scope',
                                                     'reserved_count', 'remaining_uses', 'is_active'})

    def test_full_edit_normalizes_code_and_accepts_fixed_amount(self):
        today = timezone.localdate()
        before = self.snapshot()
        response = self.edit({
            'code': '  winter-50  ', 'name': 'Ưu đãi mùa đông', 'discount_type': 'fixed',
            'discount_value': 50000, 'start_date': today.isoformat(),
            'end_date': (today + timedelta(days=30)).isoformat(), 'is_active': False,
        })
        self.assertEqual(response.status_code, 200)
        result = response.json()['promotion']
        self.assertEqual(result['code'], 'WINTER-50')
        self.assertEqual(result['discount_type'], 'fixed')
        self.assertEqual(result['discount_value'], 50000)
        self.assertFalse(result['is_active'])
        self.assertEqual(result['usage_count'], 7)
        after = self.snapshot()
        self.assertEqual(after['created_at'], before['created_at'])
        self.assertEqual(after['hotel_id'], before['hotel_id'])

    def test_self_code_in_other_case_is_not_duplicate(self):
        response = self.edit({'code': ' save20 ', 'discount_value': 25})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['promotion']['code'], 'SAVE20')
        self.assertEqual(response.json()['promotion']['discount_value'], 25)
        self.assertEqual(Promotion.objects.count(), 1)

    def test_duplicate_code_is_case_insensitive_and_does_not_apply_other_changes(self):
        Promotion.objects.create(hotel=self.hotel, code='OTHER', name='Mã khác',
            discount_type=Promotion.TYPE_FIXED, discount_value=10000,
            start_date=timezone.localdate(), end_date=timezone.localdate())
        before = self.snapshot()
        response = self.edit({'code': 'other', 'name': 'Tên không được ghi'})
        self.assertEqual(response.status_code, 400)
        self.assertIn('code', response.json()['fields'])
        self.assertEqual(self.snapshot(), before)

    def test_code_uniqueness_is_scoped_to_hotel(self):
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='other-management-hotel', address='Huế')
        Promotion.objects.create(hotel=foreign, code='FOREIGN', name='Mã khác',
            discount_type=Promotion.TYPE_FIXED, discount_value=10000,
            start_date=timezone.localdate(), end_date=timezone.localdate())
        response = self.edit({'code': 'foreign'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['promotion']['code'], 'FOREIGN')

    def test_invalid_partial_edits_are_rejected_atomically(self):
        before = self.snapshot()
        invalid = [
            {'code': ''}, {'code': 'has space'}, {'code': 'ßummer20'}, {'code': '_LEADING'},
            {'code': 'A' * 51}, {'code': None}, {'name': ''}, {'name': ['bad']}, {'name': 'A' * 256},
            {'discount_type': 'unknown'}, {'discount_type': ['percentage']},
            {'discount_value': 0}, {'discount_value': 101}, {'discount_value': -1},
            {'discount_value': True}, {'discount_value': 3.5}, {'discount_value': '10'},
            {'discount_type': 'fixed', 'discount_value': 1000000001},
            {'start_date': '2026-02-30'}, {'start_date': '20261204'}, {'end_date': None},
            {'end_date': (timezone.localdate() - timedelta(days=1)).isoformat()},
            {'is_active': 'false'}, {'is_active': 0}, {'is_active': None},
        ]
        for change in invalid:
            with self.subTest(change=change):
                response = self.edit({'name': 'Tên không được ghi', **change})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(self.snapshot(), before)

    def test_partial_date_and_discount_type_changes_validate_the_merged_record(self):
        today = timezone.localdate()
        before = self.snapshot()
        response = self.edit({'start_date': (today + timedelta(days=20)).isoformat()})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.snapshot(), before)

        fixed = self.edit({'discount_type': 'fixed', 'discount_value': 50000})
        self.assertEqual(fixed.status_code, 200)
        before = self.snapshot()
        response = self.edit({'discount_type': 'percentage'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.snapshot(), before)

    def test_empty_unknown_and_read_only_fields_are_rejected(self):
        before = self.snapshot()
        for payload in [{}, {'usage_count': 999}, {'created_at': timezone.now().isoformat()},
                        {'hotel': self.hotel.id}, {'hotel_id': self.hotel.id}, {'id': 999}, {'unknown': True},
                        {'name': 'Tên không được ghi', 'usage_count': 0}]:
            with self.subTest(payload=payload):
                self.assertEqual(self.edit(payload).status_code, 400)
                self.assertEqual(self.snapshot(), before)

    def test_invalid_json_non_objects_and_content_type_have_client_errors(self):
        before = self.snapshot()
        for body in ['{', '[]', 'null', '"text"']:
            with self.subTest(body=body):
                response = self.client.patch(self.path, body, content_type='application/json')
                self.assertEqual(response.status_code, 400)
        self.assertEqual(self.client.patch(self.path, 'name=Invalid', content_type='text/plain').status_code, 415)
        self.assertEqual(self.snapshot(), before)

    def test_authorization_scopes_patch_and_delete_to_the_vendor_hotel(self):
        before = self.snapshot()
        self.client.logout()
        self.assertEqual(self.edit({'is_active': False}).status_code, 403)
        self.client.force_login(self.user)
        self.assertEqual(self.edit({'is_active': False}).status_code, 403)
        Profile.objects.filter(user=self.other).update(role=Profile.ROLE_VENDOR)
        self.client.force_login(self.other)
        self.assertEqual(self.edit({'is_active': False}).status_code, 404)
        Hotel.objects.create(owner=self.other, name='Khách sạn đối tác khác', slug='other-owner', address='Huế')
        self.assertEqual(self.edit({'is_active': False}).status_code, 404)
        self.assertEqual(self.client.delete(self.path).status_code, 404)
        self.assertEqual(self.snapshot(), before)

    def test_patch_requires_csrf_with_authenticated_session(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.vendor)
        self.assertEqual(self.edit({'is_active': False}, client=client).status_code, 403)
        token = client.get('/api/csrf/').json()['csrf_token']
        response = self.edit({'is_active': False}, client=client, HTTP_X_CSRFTOKEN=token)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()['promotion']['is_active'])

    def test_pause_and_resume_affect_future_apply_and_preserve_quote_snapshot(self):
        service, held = self.applied_hold()
        quote_before = deepcopy(held)
        self.assertEqual(self.edit({'is_active': False}).status_code, 200)
        with self.assertRaises(BookingError) as raised:
            service.apply_hold_promotion(held['hold_id'], {
                'quote_id': held['quote_id'], 'promotion_code': 'SAVE20',
            }, self.user)
        self.assertEqual(raised.exception.code, 'promotion_invalid')
        self.assertEqual(service.get_room_hold(held['hold_id'], self.user), quote_before)

        self.assertEqual(self.edit({'is_active': True, 'discount_value': 30}).status_code, 200)
        applied = service.apply_hold_promotion(held['hold_id'], {
            'quote_id': held['quote_id'], 'promotion_code': 'SAVE20',
        }, self.user)
        self.assertEqual(applied['price']['discount_amount'], 300000)
        self.assertEqual(applied['price']['total'], 770000)
        self.assertEqual(applied['expires_at'], held['expires_at'])
        self.assertEqual(BookingQuote.objects.get(quote_id=held['quote_id']).price, held['price'])

    def test_edit_and_pause_leave_existing_held_quote_bookable_at_original_discount(self):
        service, held = self.applied_hold()
        self.assertEqual(self.edit({'name': 'Tên mới', 'code': 'NEW30', 'discount_value': 30, 'is_active': False}).status_code, 200)
        self.assertEqual(service.get_room_hold(held['hold_id'], self.user), held)
        booked = service.create_booking(booking_request(held), self.user).booking
        self.assertEqual(booked.price, held['price'])
        self.assertEqual(booked.price['promotion']['code'], 'SAVE20')
        self.assertEqual(booked.price['promotion']['name'], self.promotion.name)
        self.assertEqual(booked.total, 880000)
        self.promotion.refresh_from_db()
        self.assertEqual(self.promotion.usage_count, 8)

    def test_delete_leaves_existing_held_quote_bookable(self):
        service, held = self.applied_hold()
        self.assertEqual(self.client.delete(self.path).status_code, 200)
        self.assertFalse(Promotion.objects.filter(pk=self.promotion.pk).exists())
        self.assertEqual(service.get_room_hold(held['hold_id'], self.user), held)
        self.assertEqual(service.create_booking(booking_request(held), self.user).booking.total, 880000)

    def test_reusing_deleted_code_does_not_rebind_held_quote_or_count_replacement_usage(self):
        service, held = self.applied_hold()
        captured_price = deepcopy(held['price'])
        original_promotion_id = self.promotion.pk
        self.assertEqual(self.client.delete(self.path).status_code, 200)
        response = self.client.post(self.collection_path, json.dumps({
            'code': self.promotion.code, 'name': 'Ưu đãi thay thế khác',
            'discount_type': 'percentage', 'discount_value': 50,
            'start_date': timezone.localdate().isoformat(), 'end_date': timezone.localdate().isoformat(),
        }), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        replacement = Promotion.objects.get(pk=response.json()['id'])
        self.assertNotEqual(replacement.pk, original_promotion_id)
        self.assertEqual(replacement.code, captured_price['promotion']['code'])
        self.assertEqual(replacement.usage_count, 0)

        booked = service.create_booking(booking_request(held), self.user).booking
        self.assertEqual(booked.price, captured_price)
        self.assertEqual(booked.total, 880000)
        self.assertEqual(booked.price['promotion']['id'], original_promotion_id)
        self.assertEqual(booked.price['promotion']['name'], self.promotion.name)
        replacement.refresh_from_db()
        self.assertEqual(replacement.usage_count, 0)

    def test_duplicate_integrity_error_maps_to_validation_error_without_partial_write(self):
        before = self.snapshot()
        with patch('app.views_vendor._promotion_code_exists', side_effect=[False, True]):
            with patch.object(Promotion, 'save', side_effect=IntegrityError):
                response = self.edit({'code': 'CONCURRENT', 'name': 'Không ghi'})
        self.assertEqual(response.status_code, 400)
        self.assertIn('code', response.json()['fields'])
        self.assertEqual(self.snapshot(), before)
