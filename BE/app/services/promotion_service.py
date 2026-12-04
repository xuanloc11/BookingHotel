import json

from django.db.models import Count, F, Func, TextField
from django.utils import timezone

from app.models import RoomHold
from app.services.errors import BookingError


class _PromotionIdJSON(Func):
    """Keep a numeric JSON string distinct from an integer when Django decodes SQLite transforms."""
    function = 'JSON_QUOTE'
    output_field = TextField()

    def as_postgresql(self, compiler, connection, **extra_context):
        sql, params = compiler.compile(self.source_expressions[0])
        return f'CAST({sql} AS text)', params


def active_promotion_holds(hotel_id):
    now = timezone.now()
    return RoomHold.objects.filter(hotel_id=hotel_id, is_active=True, expires_at__gt=now,
        quote__hotel_id=hotel_id, quote__expires_at__gt=now, quote__booking__isnull=True)


def promotion_hold_counts(hotel_id, *, exclude_hold_id=None, user_id=None):
    """Count claims from current quote pointers, including holds issued before usage limits.

    Callers changing claims already hold the hotel lock used by booking and vendor edits.
    Historical or consumed quotes do not reserve another use alongside usage_count.
    """
    holds = active_promotion_holds(hotel_id)
    if exclude_hold_id is not None:
        holds = holds.exclude(hold_id=exclude_hold_id)
    if user_id is not None:
        holds = holds.filter(user_id=user_id)
    grouped = holds.order_by().annotate(promotion_id_json=_PromotionIdJSON(F('quote__price__promotion__id'))).values(
        'promotion_id_json').annotate(reserved_count=Count('pk'))
    counts = {}
    for row in grouped:
        promotion_id = json.loads(row['promotion_id_json'] or 'null')
        if type(promotion_id) is int and promotion_id > 0:
            counts[promotion_id] = row['reserved_count']
    return counts


def require_promotion_capacity(promotion, *, already_claimed=False, exclude_hold_id=None):
    if promotion.usage_limit is None or already_claimed:
        return
    reserved = promotion_hold_counts(promotion.hotel_id, exclude_hold_id=exclude_hold_id).get(promotion.pk, 0)
    if promotion.usage_count + reserved >= promotion.usage_limit:
        message = 'Mã khuyến mãi đã hết lượt sử dụng hoặc các lượt còn lại đang được giữ.'
        raise BookingError(message, code='promotion_exhausted', fields={'promotion_code': message})
