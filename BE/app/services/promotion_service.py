import json

from django.db.models import Count, F, Func, TextField
from django.utils import timezone

from app.models import Booking, Promotion, RoomHold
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


def _promotion_snapshot_counts(records, promotion_id_path):
    grouped = records.order_by().annotate(promotion_id_json=_PromotionIdJSON(F(promotion_id_path))).values(
        'promotion_id_json').annotate(snapshot_count=Count('pk'))
    counts = {}
    for row in grouped:
        promotion_id = json.loads(row['promotion_id_json'] or 'null')
        if type(promotion_id) is int and promotion_id > 0:
            counts[promotion_id] = row['snapshot_count']
    return counts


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
    return _promotion_snapshot_counts(holds, 'quote__price__promotion__id')


def promotion_booking_counts(hotel_id, *, user_id):
    """Retain account usage from immutable booking snapshots, regardless of status or quote retention."""
    bookings = Booking.objects.filter(hotel_id=hotel_id, user_id=user_id)
    return _promotion_snapshot_counts(bookings, 'price__promotion__id')


def require_promotion_audience(promotion, *, user_id):
    """Audience applies to explicit code requests; issued quotes keep their accepted price."""
    if promotion.guest_scope == Promotion.GUEST_ALL:
        return
    returning = Booking.objects.filter(hotel_id=promotion.hotel_id, user_id=user_id,
        status=Booking.STATUS_COMPLETED).exists()
    if ((promotion.guest_scope == Promotion.GUEST_NEW and not returning)
            or (promotion.guest_scope == Promotion.GUEST_RETURNING and returning)):
        return
    message = ('Mã khuyến mãi này chỉ dành cho khách mới chưa có đơn hoàn tất tại khách sạn này.'
               if promotion.guest_scope == Promotion.GUEST_NEW else
               'Mã khuyến mãi này chỉ dành cho khách quay lại đã có đơn hoàn tất tại khách sạn này.')
    raise BookingError(message, code='promotion_not_eligible', fields={'promotion_code': message})


def require_promotion_capacity(promotion, *, user_id, already_claimed=False, exclude_hold_id=None):
    if already_claimed:
        return
    if promotion.usage_limit is not None:
        reserved = promotion_hold_counts(promotion.hotel_id, exclude_hold_id=exclude_hold_id).get(promotion.pk, 0)
        if promotion.usage_count + reserved >= promotion.usage_limit:
            message = 'Mã khuyến mãi đã hết lượt sử dụng hoặc các lượt còn lại đang được giữ.'
            raise BookingError(message, code='promotion_exhausted', fields={'promotion_code': message})
    if promotion.per_user_limit is not None:
        used = promotion_booking_counts(promotion.hotel_id, user_id=user_id).get(promotion.pk, 0)
        reserved = promotion_hold_counts(promotion.hotel_id, user_id=user_id,
            exclude_hold_id=exclude_hold_id).get(promotion.pk, 0)
        if used + reserved >= promotion.per_user_limit:
            message = 'Tài khoản của bạn đã đạt giới hạn sử dụng mã này hoặc các lượt còn lại đang được giữ.'
            raise BookingError(message, code='promotion_user_limit_reached', fields={'promotion_code': message})
