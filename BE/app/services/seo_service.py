"""Bounded public sitemap feeds, sharing the hotel's canonical URL eligibility."""
from django.db.models import BigIntegerField, CharField, Exists, ExpressionWrapper, F, OuterRef, Q, Value
from django.db.models.functions import Cast, Trim

from app.models import Hotel
from app.services.errors import BookingError


HOTEL_SITEMAP_SHARD_SIZE = 5000
MAX_HOTEL_ID = 2 ** 63 - 1
MAX_HOTEL_SITEMAP_SHARD = (MAX_HOTEL_ID - 1) // HOTEL_SITEMAP_SHARD_SIZE + 1


def page_number(query, key, default, maximum=None):
    value = query.get(key)
    if value is None:
        return default
    if not value or not value.isascii() or not value.isdecimal():
        raise BookingError(f'Tham số {key} phải là số nguyên không âm.', fields={key: 'Giá trị không hợp lệ.'})
    # Avoid converting unbounded decimal strings or sending integers outside the DB's range.
    digits = value.lstrip('0') or '0'
    number = int(digits) if len(digits) <= 19 else MAX_HOTEL_ID + 1
    if maximum is not None and not 1 <= number <= maximum:
        raise BookingError(f'Tham số {key} phải từ 1 đến {maximum}.', fields={key: 'Giá trị không hợp lệ.'})
    return min(number, MAX_HOTEL_ID)


def optional_shard(query):
    value = query.get('shard')
    if value is None:
        return None
    if not value or not value.isascii() or not value.isdecimal() or value.startswith('0'):
        raise BookingError('Tham số shard phải là số nguyên dương.', fields={'shard': 'Giá trị không hợp lệ.'})
    return int(value) if len(value) <= 19 else MAX_HOTEL_ID + 1


def public_sitemap_hotels():
    # Slug lookup precedes numeric ID lookup. Keep this subquery global: a numeric
    # slug in another shard can hide the legacy fallback URL of this hotel.
    shadowing_hotels = Hotel.objects.filter(
        status=Hotel.STATUS_APPROVED,
        slug=Cast(OuterRef('pk'), output_field=CharField()),
    )
    return Hotel.objects.filter(status=Hotel.STATUS_APPROVED).alias(
        seo_fallback_shadowed=Exists(shadowing_hotels), seo_trimmed_slug=Trim('slug'),
    ).exclude(
        (Q(slug__isnull=True) | Q(seo_trimmed_slug='')) & Q(seo_fallback_shadowed=True),
    )


def hotel_sitemap_page(after_id, limit, shard=None):
    hotels = public_sitemap_hotels().filter(pk__gt=after_id)
    if shard is not None:
        if shard > MAX_HOTEL_SITEMAP_SHARD:
            return {'results': [], 'next_after_id': None}
        lower_id = (shard - 1) * HOTEL_SITEMAP_SHARD_SIZE
        upper_id = min(shard * HOTEL_SITEMAP_SHARD_SIZE, MAX_HOTEL_ID)
        if after_id >= upper_id:
            return {'results': [], 'next_after_id': None}
        hotels = hotels.filter(pk__gt=lower_id, pk__lte=upper_id)
    rows = list(hotels.order_by('pk').values('id', 'slug', 'updated_at')[:limit + 1])
    page = rows[:limit]
    return {
        'results': [{
            'id': row['id'],
            'slug': row['slug'] if row['slug'] and row['slug'].strip() else str(row['id']),
            'updated_at': row['updated_at'].isoformat(),
        } for row in page],
        'next_after_id': page[-1]['id'] if len(rows) > limit else None,
    }


def hotel_sitemap_shard_query(after_id):
    # Both supported databases divide these integer operands exactly. Using ceil
    # on a floating point ID would misplace hotels near the signed-bigint limit.
    shard_id = ExpressionWrapper(
        (F('pk') - Value(1)) / Value(HOTEL_SITEMAP_SHARD_SIZE) + Value(1),
        output_field=BigIntegerField(),
    )
    return public_sitemap_hotels().filter(pk__gt=after_id * HOTEL_SITEMAP_SHARD_SIZE).annotate(
        sitemap_shard=shard_id,
    ).order_by('sitemap_shard').values_list('sitemap_shard', flat=True).distinct()


def hotel_sitemap_shard_page(after_id, limit):
    if after_id >= MAX_HOTEL_SITEMAP_SHARD:
        return {'results': [], 'next_after_id': None}
    rows = list(hotel_sitemap_shard_query(after_id)[:limit + 1])
    page = rows[:limit]
    return {
        'results': [{'id': shard_id} for shard_id in page],
        'next_after_id': page[-1] if len(rows) > limit else None,
    }
