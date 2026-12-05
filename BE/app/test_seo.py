from datetime import datetime

from django.db import connection
from django.test import Client, TestCase
from django.test.utils import CaptureQueriesContext

from app.models import Hotel
from app.services.seo_service import (
    MAX_HOTEL_ID, MAX_HOTEL_SITEMAP_SHARD, hotel_sitemap_shard_query,
)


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


class SeoHotelSitemapShardTests(TestCase):
    feed_path = '/api/seo/hotels/'
    index_path = '/api/seo/hotel-sitemaps/'

    def hotel(self, hotel_id, slug=None, status=Hotel.STATUS_APPROVED):
        return Hotel.objects.create(
            id=hotel_id, name='Khách sạn SEO', address='Đà Nẵng', slug=slug, status=status,
        )

    def test_fixed_id_shards_include_both_boundaries_and_keep_legacy_feed(self):
        ids = [1, 5000, 5001, 10000, 10001]
        for hotel_id in ids:
            self.hotel(hotel_id, f'hotel-{hotel_id}')
        self.assertEqual(
            [row['id'] for row in self.client.get(self.feed_path).json()['results']], ids,
        )
        for shard, expected in ((1, [1, 5000]), (2, [5001, 10000]), (3, [10001]), (4, [])):
            with self.subTest(shard=shard):
                payload = self.client.get(self.feed_path, {'shard': shard}).json()
                self.assertEqual([row['id'] for row in payload['results']], expected)
                self.assertIsNone(payload['next_after_id'])
        self.assertEqual(self.client.get(self.index_path).json(), {
            'results': [{'id': 1}, {'id': 2}, {'id': 3}], 'next_after_id': None,
        })

    def test_hotel_cursor_stays_inside_selected_shard(self):
        for hotel_id in (1, 5001, 6000, 10001):
            self.hotel(hotel_id, f'hotel-{hotel_id}')
        first = self.client.get(self.feed_path, {'shard': 2, 'limit': 1}).json()
        self.assertEqual([row['id'] for row in first['results']], [5001])
        self.assertEqual(first['next_after_id'], 5001)
        final = self.client.get(self.feed_path, {'shard': 2, 'limit': 1, 'after_id': 5001}).json()
        self.assertEqual([row['id'] for row in final['results']], [6000])
        self.assertIsNone(final['next_after_id'])
        self.assertEqual(self.client.get(self.feed_path, {'shard': 2, 'after_id': 10000}).json(), {
            'results': [], 'next_after_id': None,
        })

    def test_index_lists_only_nonempty_eligible_shards_with_global_numeric_shadowing(self):
        self.hotel(17)
        self.hotel(5001, 'pending-private', Hotel.STATUS_PENDING)
        self.hotel(10001, 'public-third-shard')
        self.hotel(20001, 'rejected-private', Hotel.STATUS_REJECTED)
        self.hotel(50001, '17')
        first = self.client.get(self.index_path, {'limit': 1}).json()
        self.assertEqual(first, {'results': [{'id': 3}], 'next_after_id': 3})
        final = self.client.get(self.index_path, {'limit': 1, 'after_id': 3}).json()
        self.assertEqual(final, {'results': [{'id': 11}], 'next_after_id': None})
        self.assertEqual(self.client.get(self.feed_path, {'shard': 1}).json(), {
            'results': [], 'next_after_id': None,
        })
        shadowing_page = self.client.get(self.feed_path, {'shard': 11}).json()
        self.assertEqual([(row['id'], row['slug']) for row in shadowing_page['results']], [(50001, '17')])
        Hotel.objects.filter(pk=50001).update(status=Hotel.STATUS_PENDING)
        self.assertEqual(self.client.get(self.index_path).json(), {
            'results': [{'id': 1}, {'id': 3}], 'next_after_id': None,
        })
        self.assertEqual(self.client.get(self.feed_path, {'shard': 1}).json()['results'][0]['slug'], '17')

    def test_shard_ids_remain_stable_after_approval_changes_and_deletion(self):
        for hotel_id in (1, 5001, 10001):
            self.hotel(hotel_id, f'hotel-{hotel_id}')
        Hotel.objects.filter(pk=1).update(status=Hotel.STATUS_PENDING)
        Hotel.objects.filter(pk=10001).delete()
        self.assertEqual(self.client.get(self.index_path).json(), {
            'results': [{'id': 2}], 'next_after_id': None,
        })
        Hotel.objects.filter(pk=1).update(status=Hotel.STATUS_APPROVED)
        self.assertEqual(self.client.get(self.index_path).json(), {
            'results': [{'id': 1}, {'id': 2}], 'next_after_id': None,
        })
        self.assertEqual(self.client.get(self.feed_path, {'shard': 2}).json()['results'][0]['id'], 5001)

    def test_index_default_maximum_limit_and_keyset_are_bounded(self):
        Hotel.objects.bulk_create([
            Hotel(id=index * 5000 + 1, name='Hotel', address='Đà Nẵng',
                  slug=f'hotel-{index}', status=Hotel.STATUS_APPROVED)
            for index in range(501)
        ])
        for query in ({}, {'limit': 500}):
            with self.subTest(query=query):
                payload = self.client.get(self.index_path, query).json()
                self.assertEqual(payload['results'], [{'id': index} for index in range(1, 501)])
                self.assertEqual(payload['next_after_id'], 500)
                self.assertEqual(self.client.get(self.index_path, {'after_id': 500}).json(), {
                    'results': [{'id': 501}], 'next_after_id': None,
                })

    def test_empty_and_huge_valid_cursors_and_shards_end_safely(self):
        empty = {'results': [], 'next_after_id': None}
        self.assertEqual(self.client.get(self.index_path).json(), empty)
        self.hotel(1, 'first-hotel')
        for value in (str(MAX_HOTEL_SITEMAP_SHARD + 1), str(MAX_HOTEL_ID), '9' * 1000):
            with self.subTest(value=value), self.assertNumQueries(0):
                response = self.client.get(self.feed_path, {'shard': value})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), empty)
                response = self.client.get(self.index_path, {'after_id': value})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), empty)

    def test_bigint_shard_arithmetic_is_exact_and_last_upper_bound_is_clamped(self):
        previous_boundary = (MAX_HOTEL_SITEMAP_SHARD - 1) * 5000
        for hotel_id in (previous_boundary, previous_boundary + 1, MAX_HOTEL_ID):
            self.hotel(hotel_id, f'hotel-{hotel_id}')
        self.assertEqual(self.client.get(self.index_path, {'after_id': MAX_HOTEL_SITEMAP_SHARD - 2}).json(), {
            'results': [{'id': MAX_HOTEL_SITEMAP_SHARD - 1}, {'id': MAX_HOTEL_SITEMAP_SHARD}],
            'next_after_id': None,
        })
        payload = self.client.get(self.feed_path, {'shard': MAX_HOTEL_SITEMAP_SHARD}).json()
        self.assertEqual([row['id'] for row in payload['results']], [previous_boundary + 1, MAX_HOTEL_ID])
        self.assertIsNone(payload['next_after_id'])

    def test_invalid_shards_are_rejected_before_querying(self):
        for shard in ('', '0', '-1', '01', '0001', '1.0', '1e2', 'abc', ' 1', '1 ', '+1', '١', '５'):
            with self.subTest(shard=shard), self.assertNumQueries(0):
                response = self.client.get(self.feed_path, {'shard': shard})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['code'], 'invalid_request')
                self.assertIn('shard', response.json()['fields'])

    def test_index_invalid_cursor_and_limit_are_rejected_before_querying(self):
        invalid_queries = [
            {'after_id': value} for value in ('', '-1', '1.0', '1e2', 'abc', ' 1', '+1', '١')
        ] + [{'limit': value} for value in ('', '0', '-1', '501', '1.5', 'all', '５')]
        for query in invalid_queries:
            with self.subTest(query=query), self.assertNumQueries(0):
                response = self.client.get(self.index_path, query)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['code'], 'invalid_request')
                self.assertIn(next(iter(query)), response.json()['fields'])

    def test_index_only_allows_anonymous_get(self):
        for method in ('post', 'put', 'patch', 'delete', 'head', 'options'):
            with self.subTest(method=method):
                response = getattr(self.client, method)(self.index_path)
                self.assertEqual(response.status_code, 405)
                self.assertEqual(response.headers['Allow'], 'GET')

    def test_index_uses_one_minimal_distinct_query_with_pk_cursor_before_grouping(self):
        self.hotel(5001, 'minimal-query')
        with CaptureQueriesContext(connection) as queries:
            response = self.client.get(self.index_path, {'limit': 1, 'after_id': 1})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'results': [{'id': 2}], 'next_after_id': None})
        self.assertEqual(len(queries), 1)
        sql = queries[0]['sql']
        self.assertIn('SELECT DISTINCT', sql.upper())
        self.assertIn('LIMIT 2', sql.upper())
        self.assertIn('"app_hotel"."id" > 5000', sql)
        self.assertNotIn(' JOIN ', sql.upper())
        self.assertNotIn('COUNT(', sql.upper())
        for private_or_heavy_field in ('owner_id', 'amenities', 'description', 'address', 'price_per_night', 'updated_at'):
            self.assertNotIn(f'"{private_or_heavy_field}"', sql)

    def test_shard_query_compiles_for_postgresql_with_integer_operands(self):
        from django.db.backends.postgresql.base import DatabaseWrapper

        postgres = DatabaseWrapper({'ENGINE': 'django.db.backends.postgresql', 'NAME': 'compile_only'}, alias='compile_only')
        sql, params = hotel_sitemap_shard_query(3)[:2].query.get_compiler(connection=postgres).as_sql()
        self.assertIn('SELECT DISTINCT', sql.upper())
        self.assertIn('LIMIT 2', sql.upper())
        self.assertIn('"app_hotel"."id" > %s', sql)
        self.assertIn(15000, params)
        self.assertTrue(all(isinstance(value, int) for value in params[:3]))
        self.assertEqual(params[:3], (1, 5000, 1))
