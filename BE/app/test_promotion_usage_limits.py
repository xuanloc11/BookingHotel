from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from copy import deepcopy
from datetime import date, timedelta
import json
from threading import Barrier, Event
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, connections, transaction
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase, TransactionTestCase, skipUnlessDBFeature
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from app.models import Booking, BookingQuote, Hotel, Promotion, RoomAvailability, RoomHold
from app.services.booking_service import BookingService
from app.services.errors import BookingError
from app.services.promotion_service import promotion_hold_counts
from app.tests import booking_request, fixtures


class PromotionUsageManagementTests(TestCase):
    def setUp(self):
        self.user, _, self.vendor, self.hotel, _, _, _ = fixtures()
        self.client.force_login(self.vendor)
        today = timezone.localdate().isoformat()
        self.payload = {'code': 'LIMITED', 'name': 'Ưu đãi giới hạn', 'discount_type': 'percentage',
                        'discount_value': 20, 'start_date': today, 'end_date': today}
        self.promotion = Promotion.objects.create(hotel=self.hotel, **self.payload, usage_count=7, usage_limit=10)
        self.collection = '/api/vendor/promotions/'
        self.path = f'{self.collection}{self.promotion.pk}/'

    def edit(self, fields, client=None, **headers):
        return (client or self.client).patch(self.path, json.dumps(fields), content_type='application/json', **headers)

    def test_default_and_explicit_null_create_unlimited_promotions_with_read_only_availability(self):
        for index, fields in enumerate([{}, {'usage_limit': None}]):
            response = self.client.post(self.collection, json.dumps({**self.payload, 'code': f'UNLIMITED{index}', **fields}),
                                        content_type='application/json')
            self.assertEqual(response.status_code, 200)
            self.assertIsNone(Promotion.objects.get(pk=response.json()['id']).usage_limit)
        listed = {row['code']: row for row in self.client.get(self.collection).json()['promotions']}
        self.assertEqual((listed['LIMITED']['usage_limit'], listed['LIMITED']['reserved_count'],
                          listed['LIMITED']['remaining_uses']), (10, 0, 3))
        for code in ['UNLIMITED0', 'UNLIMITED1']:
            self.assertEqual((listed[code]['usage_limit'], listed[code]['reserved_count'],
                              listed[code]['remaining_uses']), (None, 0, None))

    def test_limits_accept_both_boundaries_omission_preserves_null_clears_and_lowering_keeps_history(self):
        for limit in [1, 1_000_000]:
            response = self.client.post(self.collection, json.dumps({**self.payload, 'code': f'BOUNDARY{limit}',
                                        'usage_limit': limit}), content_type='application/json')
            self.assertEqual(response.status_code, 200)
            self.assertEqual(Promotion.objects.get(pk=response.json()['id']).usage_limit, limit)
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        response = self.edit({'name': 'Tên mới'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['promotion']['usage_limit'], 10)
        response = self.edit({'usage_limit': 1})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['promotion']['remaining_uses'], 0)
        self.assertEqual(response.json()['promotion']['usage_count'], 7)
        response = self.edit({'usage_limit': None})
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.json()['promotion']['remaining_uses'])
        self.assertIsNone(response.json()['promotion']['usage_limit'])
        self.assertEqual(Promotion.objects.get(pk=self.promotion.pk).created_at, before['created_at'])

    def test_invalid_limits_and_read_only_counters_reject_the_whole_mutation(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        for value in [0, -1, 1_000_001, True, False, 2.0, 2.5, '2', '', [], {}]:
            with self.subTest(value=value):
                response = self.edit({'name': 'Không được lưu', 'usage_limit': value})
                self.assertEqual(response.status_code, 400)
                self.assertIn('usage_limit', response.json()['fields'])
                self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
                response = self.client.post(self.collection, json.dumps({**self.payload, 'code': 'INVALID',
                                            'usage_limit': value}), content_type='application/json')
                self.assertEqual(response.status_code, 400)
                self.assertIn('usage_limit', response.json()['fields'])
                self.assertEqual(Promotion.objects.count(), 1)
        for field in ['usage_count', 'reserved_count', 'remaining_uses']:
            response = self.edit({'name': 'Không được lưu', field: 0})
            self.assertEqual(response.status_code, 400)
            self.assertIn(field, response.json()['fields'])
            self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)

    def test_limit_edits_require_vendor_ownership_and_csrf(self):
        before = Promotion.objects.values().get(pk=self.promotion.pk)
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='usage-other', address='Huế')
        promotion = Promotion.objects.create(hotel=foreign, **self.payload)
        response = self.client.patch(f'{self.collection}{promotion.pk}/', json.dumps({'usage_limit': 1}),
                                     content_type='application/json')
        self.assertEqual(response.status_code, 404)
        customer = Client()
        customer.force_login(self.user)
        self.assertEqual(self.edit({'usage_limit': 1}, client=customer).status_code, 403)
        self.assertEqual(self.edit({'usage_limit': 1}, client=Client()).status_code, 403)
        csrf_client = Client(enforce_csrf_checks=True)
        csrf_client.force_login(self.vendor)
        self.assertEqual(self.edit({'usage_limit': 1}, client=csrf_client).status_code, 403)
        self.assertEqual(Promotion.objects.values().get(pk=self.promotion.pk), before)
        token = csrf_client.get('/api/csrf/').json()['csrf_token']
        self.assertEqual(self.edit({'usage_limit': 1}, client=csrf_client, HTTP_X_CSRFTOKEN=token).status_code, 200)

    def test_database_constraint_guards_writes_outside_the_api(self):
        for limit in [0, -1, 1_000_001]:
            with self.subTest(limit=limit):
                with self.assertRaises(IntegrityError), transaction.atomic():
                    Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=limit)
        for limit in [None, 1, 1_000_000]:
            Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=limit)
            self.assertEqual(Promotion.objects.get(pk=self.promotion.pk).usage_limit, limit)

    def test_listing_many_promotions_uses_one_grouped_hold_query(self):
        for index in range(8):
            Promotion.objects.create(hotel=self.hotel, **{**self.payload, 'code': f'EXTRA{index}'})
        with CaptureQueriesContext(connection) as captured:
            response = self.client.get(self.collection)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json()['promotions']), 9)
        hold_queries = [query['sql'] for query in captured.captured_queries
                        if 'FROM "app_roomhold"' in query['sql']]
        self.assertEqual(len(hold_queries), 1, hold_queries)
        self.assertIn('GROUP BY', hold_queries[0])

    def test_promotion_listing_remains_available_for_pending_and_rejected_owned_hotels(self):
        for status in [Hotel.STATUS_PENDING, Hotel.STATUS_REJECTED]:
            with self.subTest(status=status):
                Hotel.objects.filter(pk=self.hotel.pk).update(status=status)
                response = self.client.get(self.collection)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['promotions'][0]['id'], self.promotion.pk)


class HoldPromotionUsageTests(TestCase):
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
        self.promotion = Promotion.objects.create(hotel=self.hotel, code='LASTUSE', name='Lượt cuối',
            discount_type='percentage', discount_value=20, start_date=today, end_date=today, usage_limit=1)
        self.alternative = Promotion.objects.create(hotel=self.hotel, code='OTHER', name='Mã khác',
            discount_type='fixed', discount_value=50_000, start_date=today, end_date=today, usage_limit=1)

    def new_hold(self, user):
        quote = self.service.create_quote(self.selection, user)
        return self.service.create_room_hold({'quote_id': quote['quote_id']}, user)

    def apply(self, *, held=None, code='LASTUSE', client=None):
        held = held or self.hold
        return (client or self.client).post(f'/api/holds/{held["hold_id"]}/promotion/', json.dumps({
            'quote_id': held['quote_id'], 'promotion_code': code,
        }), content_type='application/json')

    def listed(self, promotion=None):
        promotion = promotion or self.promotion
        rows = self.vendor_client.get('/api/vendor/promotions/').json()['promotions']
        return next(row for row in rows if row['id'] == promotion.pk)

    def state(self):
        return deepcopy({
            'quotes': list(BookingQuote.objects.order_by('pk').values()),
            'holds': list(RoomHold.objects.order_by('pk').values()),
            'stock': list(RoomAvailability.objects.order_by('pk').values()),
            'usage': list(Promotion.objects.order_by('pk').values_list('pk', 'usage_count')),
        })

    def expect_exhausted(self, **kwargs):
        before = self.state()
        response = self.apply(**kwargs)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_exhausted')
        self.assertIn('promotion_code', response.json()['fields'])
        self.assertEqual(self.state(), before)

    def test_last_use_is_reserved_by_apply_and_other_customer_is_rejected_without_any_mutation(self):
        response = self.apply()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['price']['total'], 880_000)
        self.assertEqual((self.listed()['reserved_count'], self.listed()['remaining_uses'], self.listed()['usage_count']),
                         (1, 0, 0))
        self.expect_exhausted(held=self.other_hold, client=self.other_client)

    def test_reapplying_same_id_keeps_one_claim_even_after_limit_is_lowered_below_used_and_reserved(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=2)
        first = self.apply().json()
        second = self.apply(held=self.other_hold, client=self.other_client).json()
        edited = self.vendor_client.patch(f'/api/vendor/promotions/{self.promotion.pk}/',
            json.dumps({'usage_limit': 1}), content_type='application/json')
        self.assertEqual(edited.status_code, 200)
        self.assertEqual((edited.json()['promotion']['reserved_count'], edited.json()['promotion']['remaining_uses']),
                         (2, 0))
        reapplied = self.apply(held=first)
        self.assertEqual(reapplied.status_code, 200)
        self.assertEqual(reapplied.json()['expires_at'], first['expires_at'])
        self.assertEqual(self.listed()['reserved_count'], 2)
        self.assertEqual(self.apply(held=second, client=self.other_client).status_code, 200)

    def test_failed_switch_retains_old_discount_and_both_claims(self):
        accepted = self.apply(code='OTHER').json()
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)
        self.expect_exhausted(held=accepted)
        self.assertEqual((self.listed()['reserved_count'], self.listed(self.alternative)['reserved_count']), (1, 1))
        self.assertEqual(RoomHold.objects.get(hold_id=self.hold['hold_id']).quote.price, accepted['price'])

    def test_switching_to_another_code_releases_the_old_claim_without_stacking_discounts(self):
        first = self.apply().json()
        switched = self.apply(held=first, code='OTHER')
        self.assertEqual(switched.status_code, 200)
        self.assertEqual(switched.json()['price']['total'], 1_045_000)
        self.assertEqual((self.listed()['reserved_count'], self.listed(self.alternative)['reserved_count']), (0, 1))
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)

    def test_clearing_a_code_releases_its_claim_and_keeps_the_hold_expiry(self):
        accepted = self.apply().json()
        cleared = self.apply(held=accepted, code='')
        self.assertEqual(cleared.status_code, 200)
        self.assertEqual(cleared.json()['expires_at'], accepted['expires_at'])
        self.assertIsNone(cleared.json()['price']['promotion'])
        self.assertEqual((self.listed()['reserved_count'], self.listed()['remaining_uses']), (0, 1))
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)

    def test_releasing_and_superseding_a_hold_each_release_the_claim(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        self.assertEqual(self.listed()['reserved_count'], 0)
        self.hold = self.new_hold(self.user)
        self.assertEqual(self.apply().status_code, 200)
        self.hold = self.new_hold(self.user)
        self.assertEqual(self.listed()['reserved_count'], 0)
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)

    def test_expired_hold_expired_quote_and_inactive_hold_do_not_reserve_a_use(self):
        for target in ['hold', 'quote', 'inactive']:
            with self.subTest(target=target):
                accepted = self.apply().json()
                hold = RoomHold.objects.get(hold_id=accepted['hold_id'])
                original_expiry = hold.expires_at
                if target == 'hold':
                    RoomHold.objects.filter(pk=hold.pk).update(expires_at=timezone.now() - timedelta(seconds=1))
                elif target == 'quote':
                    BookingQuote.objects.filter(pk=hold.quote_id).update(expires_at=timezone.now() - timedelta(seconds=1))
                else:
                    RoomHold.objects.filter(pk=hold.pk).update(is_active=False)
                self.assertEqual(self.listed()['reserved_count'], 0)
                other = self.apply(held=self.other_hold, client=self.other_client)
                self.assertEqual(other.status_code, 200)
                self.other_hold = self.apply(held=other.json(), code='', client=self.other_client).json()
                RoomHold.objects.filter(pk=hold.pk).update(is_active=False, expires_at=original_expiry)
                self.hold = self.new_hold(self.user)

    def test_existing_unlimited_claims_are_counted_when_a_limit_is_added(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=None)
        accepted = self.apply().json()
        self.assertEqual(self.listed()['reserved_count'], 1)
        self.assertIsNone(self.listed()['remaining_uses'])
        edited = self.vendor_client.patch(f'/api/vendor/promotions/{self.promotion.pk}/', json.dumps({'usage_limit': 1}),
                                          content_type='application/json')
        self.assertEqual((edited.json()['promotion']['reserved_count'], edited.json()['promotion']['remaining_uses']), (1, 0))
        self.expect_exhausted(held=self.other_hold, client=self.other_client)
        self.assertEqual(self.apply(held=accepted).status_code, 200)

    def test_booking_converts_reservation_to_historical_usage_and_cancel_or_retry_does_not_refund_it(self):
        accepted = self.apply().json()
        payload = booking_request(accepted)
        created = self.service.create_booking(payload, self.user)
        self.assertEqual((self.listed()['usage_count'], self.listed()['reserved_count'], self.listed()['remaining_uses']),
                         (1, 0, 0))
        self.assertFalse(self.service.create_booking(payload, self.user).created)
        self.service.cancel_booking(created.booking.booking_id, self.user)
        self.assertEqual(self.listed()['usage_count'], 1)
        self.expect_exhausted(held=self.other_hold, client=self.other_client)
        # Even a stale active flag cannot double-count a consumed quote as another reservation.
        RoomHold.objects.filter(hold_id=accepted['hold_id']).update(is_active=True)
        self.assertEqual(self.listed()['reserved_count'], 0)

    def test_accepted_holds_are_bookable_after_limit_lowering_pause_and_date_edits(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=2)
        first = self.apply().json()
        second = self.apply(held=self.other_hold, client=self.other_client).json()
        response = self.vendor_client.patch(f'/api/vendor/promotions/{self.promotion.pk}/', json.dumps({
            'usage_limit': 1, 'is_active': False, 'stay_start_date': (timezone.localdate() + timedelta(days=20)).isoformat(),
        }), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        for held, user in [(first, self.user), (second, self.other)]:
            result = self.service.create_booking(booking_request(held), user)
            self.assertEqual(result.booking.price, held['price'])
            self.assertFalse(self.service.create_booking(booking_request(held), user).created)
        self.assertEqual((self.listed()['usage_count'], self.listed()['reserved_count'], self.listed()['remaining_uses']),
                         (2, 0, 0))

    def test_deleting_and_recreating_a_code_never_shares_usage_or_claims_between_promotion_ids(self):
        accepted = self.apply().json()
        old_id = self.promotion.pk
        self.promotion.delete()
        self.alternative.code = 'LASTUSE'
        self.alternative.save(update_fields=['code'])
        self.assertNotEqual(old_id, self.alternative.pk)
        response = self.apply(held=self.other_hold, client=self.other_client)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.listed(self.alternative)['reserved_count'], 1)
        self.assertEqual(response.json()['price']['promotion']['id'], self.alternative.pk)
        self.service.create_booking(booking_request(accepted), self.user)
        self.assertEqual((self.listed(self.alternative)['usage_count'], self.listed(self.alternative)['reserved_count']), (0, 1))

    def test_reholding_a_released_discounted_quote_rechecks_capacity_and_rejection_preserves_other_hold(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        self.hold = self.new_hold(self.user)
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)
        before = self.state()
        response = self.client.post('/api/holds/', json.dumps({'quote_id': accepted['quote_id']}),
                                    content_type='application/json')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_exhausted')
        self.assertEqual(self.state(), before)

    def test_reholding_a_released_discounted_quote_reserves_again_when_capacity_is_available(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        self.assertEqual(self.listed()['reserved_count'], 0)
        reheld = self.service.create_room_hold({'quote_id': accepted['quote_id']}, self.user)
        self.assertEqual(reheld['price'], accepted['price'])
        self.assertEqual(reheld['expires_at'], accepted['expires_at'])
        self.assertEqual((self.listed()['reserved_count'], self.listed()['remaining_uses']), (1, 0))
        self.expect_exhausted(held=self.other_hold, client=self.other_client)

    def test_reholding_old_quote_can_transfer_an_active_same_id_claim_after_the_cap_is_lowered(self):
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=2)
        original = self.apply().json()
        current = self.apply(held=original).json()
        self.assertNotEqual(current['quote_id'], original['quote_id'])
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)
        Promotion.objects.filter(pk=self.promotion.pk).update(usage_limit=1)
        transferred = self.service.create_room_hold({'quote_id': original['quote_id']}, self.user)
        self.assertEqual(transferred['quote_id'], original['quote_id'])
        self.assertEqual(self.listed()['reserved_count'], 2)
        self.assertEqual(RoomHold.objects.filter(user=self.user, is_active=True).count(), 1)

    def test_released_quote_for_a_deleted_promotion_cannot_create_an_untracked_discount_claim(self):
        accepted = self.apply().json()
        self.service.release_hold(accepted['hold_id'], self.user)
        self.promotion.delete()
        before = self.state()
        response = self.client.post('/api/holds/', json.dumps({'quote_id': accepted['quote_id']}),
                                    content_type='application/json')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_invalid')
        self.assertEqual(self.state(), before)

    def test_expired_claim_cannot_be_grandfathered_when_reapplying_or_reholding(self):
        accepted = self.apply().json()
        RoomHold.objects.filter(hold_id=accepted['hold_id']).update(expires_at=timezone.now() - timedelta(seconds=1))
        self.assertEqual(self.apply(held=self.other_hold, client=self.other_client).status_code, 200)
        before = self.state()
        expired = self.apply(held=accepted)
        self.assertEqual(expired.status_code, 409)
        self.assertEqual(expired.json()['code'], 'hold_expired')
        response = self.client.post('/api/holds/', json.dumps({'quote_id': accepted['quote_id']}),
                                    content_type='application/json')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['code'], 'promotion_exhausted')
        self.assertEqual(self.state(), before)

    def test_failed_quote_creation_or_hold_save_rolls_back_switch_and_retains_original_claim(self):
        accepted = self.apply().json()
        before = self.state()
        original_save = RoomHold.save

        def save_then_fail(instance, *args, **kwargs):
            original_save(instance, *args, **kwargs)
            raise RuntimeError('Injected failure after persisting the quote pointer.')

        failures = [
            patch('app.services.booking_service.BookingQuote.objects.create', side_effect=RuntimeError('Injected create failure.')),
            patch.object(RoomHold, 'save', new=save_then_fail),
        ]
        for index, failure in enumerate(failures):
            with self.subTest(index=index), failure, self.assertRaises(RuntimeError):
                self.service.apply_hold_promotion(accepted['hold_id'], {
                    'quote_id': accepted['quote_id'], 'promotion_code': self.alternative.code,
                }, self.user)
            self.assertEqual(self.state(), before)
            self.assertEqual((self.listed()['reserved_count'], self.listed(self.alternative)['reserved_count']), (1, 0))

    def test_malformed_or_cross_hotel_quote_ids_do_not_reserve_trusted_promotion_claims(self):
        quote = BookingQuote.objects.get(quote_id=self.other_hold['quote_id'])
        for value in [str(self.promotion.pk), float(self.promotion.pk), True, None, {}]:
            with self.subTest(value=value):
                quote.price = {**quote.price, 'promotion': {'id': value}}
                quote.save(update_fields=['price'])
                self.assertEqual(self.listed()['reserved_count'], 0)
        foreign = Hotel.objects.create(name='Khách sạn khác', slug='usage-foreign-quote', address='Huế')
        quote.hotel = foreign
        quote.price = {**quote.price, 'promotion': {'id': self.promotion.pk}}
        quote.save(update_fields=['hotel', 'price'])
        self.assertEqual(self.listed()['reserved_count'], 0)
        self.assertEqual(self.apply().status_code, 200)


class PromotionUsageLimitMigrationTests(TransactionTestCase):
    def test_existing_promotions_keep_conditions_dates_usage_and_unlimited_default(self):
        before = [('app', '0018_promotion_stay_dates')]
        after = [('app', '0019_promotion_usage_limits')]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate(before)
            historical = executor.loader.project_state(before).apps
            hotel = historical.get_model('app', 'Hotel').objects.create(name='Khách sạn cũ', slug='legacy-usage', address='Hà Nội')
            promotion = historical.get_model('app', 'Promotion').objects.create(
                hotel=hotel, code='LEGACY', name='Mã cũ', discount_type='fixed', discount_value=100_000,
                start_date=timezone.localdate(), end_date=timezone.localdate(), usage_count=9,
                min_nights=3, min_subtotal=2_000_000, stay_start_date=date(2027, 1, 1), stay_end_date=date(2027, 2, 1))
            executor = MigrationExecutor(connection)
            executor.migrate(after)
            migrated = executor.loader.project_state(after).apps.get_model('app', 'Promotion').objects.get(pk=promotion.pk)
            self.assertIsNone(migrated.usage_limit)
            self.assertEqual((migrated.discount_value, migrated.usage_count, migrated.min_nights, migrated.min_subtotal),
                             (100_000, 9, 3, 2_000_000))
            self.assertEqual((migrated.stay_start_date, migrated.stay_end_date), (date(2027, 1, 1), date(2027, 2, 1)))
        finally:
            MigrationExecutor(connection).migrate(latest)


class ConcurrentPromotionUsageTests(TransactionTestCase):
    @skipUnlessDBFeature('has_select_for_update')
    def test_vendor_listing_keeps_claim_and_historical_usage_consistent_while_booking_waits(self):
        user, _, vendor, hotel, _, _, selection = fixtures()
        service = BookingService()
        quote = service.create_quote(selection, user)
        hold = service.create_room_hold({'quote_id': quote['quote_id']}, user)
        promotion = Promotion.objects.create(hotel=hotel, code='CONSISTENT', name='Lượt dùng', discount_type='fixed',
            discount_value=100_000, start_date=timezone.localdate(), end_date=timezone.localdate(), usage_limit=2)
        accepted = service.apply_hold_promotion(hold['hold_id'], {
            'quote_id': hold['quote_id'], 'promotion_code': promotion.code,
        }, user)
        vendor_client = Client()
        vendor_client.force_login(vendor)
        counts_read, allow_response, booking_started = Event(), Event(), Event()

        def pause_after_counts(hotel_id):
            result = promotion_hold_counts(hotel_id)
            counts_read.set()
            if not allow_response.wait(timeout=15):
                raise RuntimeError('Vendor listing was not released.')
            return result

        def read():
            try:
                return vendor_client.get('/api/vendor/promotions/').json()['promotions'][0]
            finally:
                connections.close_all()

        def book():
            try:
                current_user = get_user_model().objects.get(pk=user.pk)
                booking_started.set()
                return BookingService().create_booking(booking_request(accepted), current_user).created
            finally:
                connections.close_all()

        with patch('app.views_vendor.promotion_hold_counts', side_effect=pause_after_counts):
            with ThreadPoolExecutor(max_workers=2) as pool:
                listing = pool.submit(read)
                try:
                    self.assertTrue(counts_read.wait(timeout=15))
                    booking = pool.submit(book)
                    self.assertTrue(booking_started.wait(timeout=15))
                    with self.assertRaises(FutureTimeoutError):
                        booking.result(timeout=0.5)
                finally:
                    allow_response.set()
                row = listing.result(timeout=15)
                self.assertTrue(booking.result(timeout=15))
        self.assertEqual((row['usage_count'], row['reserved_count'], row['remaining_uses']), (0, 1, 1))
        final_row = vendor_client.get('/api/vendor/promotions/').json()['promotions'][0]
        self.assertEqual((final_row['usage_count'], final_row['reserved_count'], final_row['remaining_uses']), (1, 0, 1))

    @skipUnlessDBFeature('has_select_for_update')
    def test_twenty_customers_competing_for_one_promotion_use_receive_one_claim(self):
        _, _, _, hotel, room, _, selection = fixtures()
        room.total_rooms = 20
        room.save(update_fields=['total_rooms'])
        RoomAvailability.objects.filter(room_type=room).update(total_rooms=20, available_rooms=20)
        promotion = Promotion.objects.create(hotel=hotel, code='ONLYONE', name='Lượt cuối', discount_type='fixed',
            discount_value=100_000, start_date=timezone.localdate(), end_date=timezone.localdate(), usage_limit=1)
        held = []
        user_model = get_user_model()
        for index in range(20):
            user = user_model.objects.create_user(username=f'promo-concurrent-{index}@example.com')
            service = BookingService()
            quote = service.create_quote(selection, user)
            held.append((user.pk, service.create_room_hold({'quote_id': quote['quote_id']}, user)))
        barrier = Barrier(20)

        def apply(item):
            try:
                user = user_model.objects.get(pk=item[0])
                barrier.wait(timeout=15)
                BookingService().apply_hold_promotion(item[1]['hold_id'], {
                    'quote_id': item[1]['quote_id'], 'promotion_code': promotion.code,
                }, user)
                return 'reserved'
            except BookingError as error:
                return error.code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=20) as pool:
            results = list(pool.map(apply, held))
        self.assertEqual(results.count('reserved'), 1, results)
        self.assertEqual(results.count('promotion_exhausted'), 19, results)
        self.assertEqual(RoomHold.objects.filter(is_active=True, quote__price__promotion__id=promotion.pk).count(), 1)
        promotion.refresh_from_db()
        self.assertEqual(promotion.usage_count, 0)
