from datetime import datetime

from django.db import connection
from django.test import Client, TestCase
from django.test.utils import CaptureQueriesContext

from app.models import Hotel


class SeoHotelFeedTests(TestCase):
    path = '/api/seo/hotels/'

    def hotel(self, slug=None, status=Hotel.STATUS_APPROVED, **values):
        return Hotel.objects.create(name='Khách sạn SEO', address='Đà Nẵng', slug=slug, status=status, **values)

    def test_anonymous_feed_contains_only_approved_public_fields(self):
        approved = self.hotel('public-hotel', description='Private description', amenities=['pool'])
        self.hotel('pending-hotel', Hotel.STATUS_PENDING)
        self.hotel('rejected-hotel', Hotel.STATUS_REJECTED)
        response = Client().get(self.path)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(set(payload), {'results', 'next_after_id'})
        self.assertIsNone(payload['next_after_id'])
        self.assertEqual(payload['results'], [{
            'id': approved.pk, 'slug': approved.slug, 'updated_at': approved.updated_at.isoformat(),
        }])
        self.assertIsInstance(payload['results'][0]['id'], int)
        self.assertIsNotNone(datetime.fromisoformat(payload['results'][0]['updated_at']).tzinfo)

    def test_blank_and_null_slugs_use_public_numeric_fallback(self):
        hotels = [self.hotel(), self.hotel(''), self.hotel('   ')]
        response = self.client.get(self.path)
        self.assertEqual(response.status_code, 200)
        self.assertEqual([(row['id'], row['slug']) for row in response.json()['results']],
                         [(hotel.pk, str(hotel.pk)) for hotel in hotels])

    def test_numeric_slug_shadows_fallback_before_pagination(self):
        shadowed = self.hotel()
        first_public = self.hotel('first-public')
        shadowing = self.hotel(str(shadowed.pk))
        last_public = self.hotel('last-public')
        first = self.client.get(self.path, {'limit': 1}).json()
        self.assertEqual([row['id'] for row in first['results']], [first_public.pk])
        self.assertEqual(first['next_after_id'], first_public.pk)
        second = self.client.get(self.path, {'limit': 1, 'after_id': first['next_after_id']}).json()
        self.assertEqual(second['results'][0]['id'], shadowing.pk)
        self.assertEqual(second['results'][0]['slug'], str(shadowed.pk))
        self.assertEqual(second['next_after_id'], shadowing.pk)
        final = self.client.get(self.path, {'limit': 1, 'after_id': second['next_after_id']}).json()
        self.assertEqual([row['id'] for row in final['results']], [last_public.pk])
        self.assertIsNone(final['next_after_id'])
        detail = self.client.get(f'/api/hotels/{shadowed.pk}/').json()
        self.assertEqual(detail['id'], shadowing.pk)

    def test_unapproved_numeric_slug_does_not_hide_approved_fallback(self):
        visible = self.hotel()
        self.hotel(str(visible.pk), Hotel.STATUS_PENDING)
        self.assertEqual([row['id'] for row in self.client.get(self.path).json()['results']], [visible.pk])

    def test_keyset_pages_progress_once_in_pk_order_and_end_with_null(self):
        hotels = [self.hotel(f'hotel-{index}') for index in range(5)]
        self.hotel('excluded-between-pages', Hotel.STATUS_PENDING)
        hotels.append(self.hotel('hotel-last'))
        cursor = 0
        seen = []
        for expected_page in (hotels[:2], hotels[2:4], hotels[4:]):
            response = self.client.get(self.path, {'after_id': cursor, 'limit': 2})
            self.assertEqual(response.status_code, 200)
            payload = response.json()
            ids = [row['id'] for row in payload['results']]
            self.assertEqual(ids, [hotel.pk for hotel in expected_page])
            seen.extend(ids)
            next_cursor = payload['next_after_id']
            if expected_page[-1] is hotels[-1]:
                self.assertIsNone(next_cursor)
            else:
                self.assertEqual(next_cursor, ids[-1])
                self.assertGreater(next_cursor, cursor)
                cursor = next_cursor
        self.assertEqual(len(seen), len(set(seen)))
        self.assertEqual(seen, [hotel.pk for hotel in hotels])
        self.assertEqual(self.client.get(self.path, {'after_id': hotels[-1].pk}).json(),
                         {'results': [], 'next_after_id': None})

    def test_default_and_maximum_limit_are_500(self):
        Hotel.objects.bulk_create([
            Hotel(name=f'Hotel {index}', address='Đà Nẵng', slug=f'hotel-{index}', status=Hotel.STATUS_APPROVED)
            for index in range(501)
        ])
        for query in ({}, {'limit': '500'}):
            with self.subTest(query=query):
                payload = self.client.get(self.path, query).json()
                self.assertEqual(len(payload['results']), 500)
                self.assertEqual(payload['next_after_id'], payload['results'][-1]['id'])
                final = self.client.get(self.path, {'after_id': payload['next_after_id']}).json()
                self.assertEqual(len(final['results']), 1)
                self.assertIsNone(final['next_after_id'])

    def test_empty_database_and_cursor_beyond_bigint_return_final_empty_page(self):
        for query in ({}, {'after_id': '999999999999999999999999999999999999999999999'}):
            with self.subTest(query=query):
                response = self.client.get(self.path, query)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {'results': [], 'next_after_id': None})

    def test_invalid_cursor_or_limit_returns_structured_400_without_queries(self):
        invalid_queries = [
            {'after_id': value} for value in ('', '-1', '1.0', '1e2', 'abc', ' 1', '+1', '١')
        ] + [{'limit': value} for value in ('', '0', '-1', '501', '1.5', 'all', '５')]
        for query in invalid_queries:
            with self.subTest(query=query), self.assertNumQueries(0):
                response = self.client.get(self.path, query)
                self.assertEqual(response.status_code, 400)
                payload = response.json()
                self.assertEqual(payload['code'], 'invalid_request')
                self.assertIn(next(iter(query)), payload['fields'])

    def test_only_get_is_allowed_without_authentication(self):
        for method in ('post', 'put', 'patch', 'delete', 'head', 'options'):
            with self.subTest(method=method):
                response = getattr(self.client, method)(self.path)
                self.assertEqual(response.status_code, 405)
                self.assertEqual(response.headers['Allow'], 'GET')

    def test_feed_uses_one_bounded_minimal_hotel_query(self):
        self.hotel('minimal-query')
        with CaptureQueriesContext(connection) as queries:
            response = self.client.get(self.path, {'limit': 1})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(queries), 1)
        sql = queries[0]['sql']
        self.assertIn('LIMIT 2', sql)
        self.assertNotIn(' JOIN ', sql.upper())
        self.assertNotIn('COUNT(', sql.upper())
        for private_or_heavy_field in ('owner_id', 'amenities', 'description', 'address', 'price_per_night'):
            self.assertNotIn(f'"{private_or_heavy_field}"', sql)
