import json
import re
from functools import wraps
from datetime import date, datetime, timedelta

from django.http import HttpRequest, JsonResponse
from django.db import IntegrityError, transaction
from django.utils import timezone
from django.views.decorators.http import require_http_methods
from django.shortcuts import get_object_or_404
from django.db.models import Sum, Count, Q
from django.db.models.functions import TruncMonth, TruncDay

from app.models import Profile, Hotel, RoomType, Booking, Review, Promotion, Transaction, VendorSetting
from app.views import _get_authenticated_user, _json_error, _parse_json_body, api_errors
from app.services.booking_service import BookingService
from app.services.inventory_service import InventoryService
from app.services.booking_validation import integer, text
from app.services.errors import BookingError
from app.services.promotion_service import promotion_hold_counts


def _is_vendor(user) -> bool:
    if not user:
        return False
    if user.is_superuser:
        return True
    profile = Profile.objects.filter(user=user).first()
    return profile and profile.role in [Profile.ROLE_VENDOR, Profile.ROLE_ADMIN]


def vendor_required(view_func):
    @wraps(view_func)
    @api_errors
    def wrapper(request: HttpRequest, *args, **kwargs):
        user = _get_authenticated_user(request)
        if not user or not _is_vendor(user):
            return _json_error('Vendor authentication required.', status=403)
        return view_func(request, user, *args, **kwargs)
    return wrapper


@require_http_methods(['GET'])
@vendor_required
def dashboard_stats(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return JsonResponse({
            'has_hotel': False,
            'total_bookings': 0,
            'total_revenue': 0,
            'recent_bookings': [],
            'rooms_count': 0
        })

    bookings = Booking.objects.filter(hotel=hotel)
    
    period = request.GET.get('period', 'all')
    start_date_param = request.GET.get('start_date')
    end_date_param = request.GET.get('end_date')
    now = datetime.now()
    end_date = now

    if period == 'custom' and start_date_param and end_date_param:
        start_date = datetime.strptime(start_date_param, '%Y-%m-%d')
        end_date = datetime.strptime(end_date_param, '%Y-%m-%d') + timedelta(days=1) - timedelta(microseconds=1)
    elif period == 'day':
        start_date = now.replace(hour=0, minute=0, second=0, microsecond=0)
    elif period == 'week':
        start_date = now - timedelta(days=7)
    elif period == 'month':
        start_date = now - timedelta(days=30)
    elif period == 'year':
        start_date = now - timedelta(days=365)
    else:
        start_date = None

    filtered_bookings = bookings
    if start_date:
        filtered_bookings = filtered_bookings.filter(created_at__gte=start_date)
    if period == 'custom':
        filtered_bookings = filtered_bookings.filter(created_at__lte=end_date)
    
    total_revenue = filtered_bookings.filter(status=Booking.STATUS_COMPLETED).aggregate(Sum('total'))['total__sum'] or 0
    total_bookings = filtered_bookings.count()
    rooms_count = hotel.room_types.count()
    
    recent_bookings = [b.to_summary() for b in filtered_bookings.order_by('-created_at')[:5]]
    
    if period in ['day', 'week', 'month']:
        trunc_func = TruncDay('created_at')
        format_str = '%d/%m'
    else:
        trunc_func = TruncMonth('created_at')
        format_str = '%m/%Y'

    stats_qs = filtered_bookings
    if not start_date:
        six_months_ago = now - timedelta(days=180)
        stats_qs = bookings.filter(created_at__gte=six_months_ago)

    period_stats = stats_qs\
        .annotate(period_group=trunc_func)\
        .values('period_group')\
        .annotate(
            revenue=Sum('total', filter=Q(status=Booking.STATUS_COMPLETED)),
            bookings_count=Count('id')
        )\
        .order_by('period_group')

    chart_data = []
    for stat in period_stats:
        if stat['period_group']:
            revenue = stat['revenue'] or 0
            chart_data.append({
                'name': stat['period_group'].strftime(format_str),
                'revenue': revenue,
                'bookings': stat['bookings_count'],
                'net_revenue': int(revenue * 0.85),
                'commission': int(revenue * 0.15)
            })

    # Status distribution
    status_stats = filtered_bookings.values('status').annotate(count=Count('id'))
    status_distribution = {s['status']: s['count'] for s in status_stats}

    # Room type stats
    from app.models import BookingRoom
    room_stats_qs = BookingRoom.objects.filter(booking__in=filtered_bookings).values('room_type_name').annotate(
        bookings_count=Count('booking', distinct=True),
        revenue=Sum('price')
    ).order_by('-bookings_count')
    
    room_type_stats = []
    for r in room_stats_qs:
        room_type_stats.append({
            'name': r['room_type_name'],
            'bookings_count': r['bookings_count'],
            'revenue': r['revenue'] or 0
        })
    
    return JsonResponse({
        'has_hotel': True,
        'hotel_name': hotel.name,
        'total_bookings': total_bookings,
        'total_revenue': total_revenue,
        'recent_bookings': recent_bookings,
        'rooms_count': rooms_count,
        'chart_data': chart_data,
        'status_distribution': status_distribution,
        'room_type_stats': room_type_stats
    })


@require_http_methods(['GET', 'POST', 'PUT'])
@vendor_required
def manage_hotel(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    
    if request.method == 'GET':
        if not hotel:
            return JsonResponse({'hotel': None})
        
        return JsonResponse({'hotel': {
            'id': hotel.id,
            'name': hotel.name,
            'province': hotel.province,
            'address': hotel.address,
            'price_per_night': hotel.price_per_night,
            'rating': hotel.rating,
            'amenities': hotel.amenities,
            'thumbnail': hotel.thumbnail,
            'description': hotel.description,
            'deposit_percentage': hotel.deposit_percentage,
            'cancellation_free_days': hotel.cancellation_free_days,
        }})
        
    try:
        payload = _parse_json_body(request)
    except ValueError as e:
        return _json_error(str(e))
        
    if request.method == 'POST':
        if hotel:
            return _json_error('You already own a hotel.', status=400)
            
        hotel = Hotel.objects.create(
            owner=user,
            name=payload.get('name', ''),
            province=payload.get('province', ''),
            address=payload.get('address', ''),
            price_per_night=payload.get('price_per_night', 0),
            amenities=payload.get('amenities', []),
            thumbnail=payload.get('thumbnail', ''),
            description=payload.get('description', ''),
            deposit_percentage=payload.get('deposit_percentage', 0),
            cancellation_free_days=payload.get('cancellation_free_days', 0),
        )
        return JsonResponse({'message': 'Hotel created.', 'id': hotel.id})
        
    if request.method == 'PUT':
        if not hotel:
            return _json_error('Hotel not found.', status=404)
            
        hotel.name = payload.get('name', hotel.name)
        hotel.province = payload.get('province', hotel.province)
        hotel.address = payload.get('address', hotel.address)
        hotel.price_per_night = payload.get('price_per_night', hotel.price_per_night)
        hotel.amenities = payload.get('amenities', hotel.amenities)
        hotel.thumbnail = payload.get('thumbnail', hotel.thumbnail)
        hotel.description = payload.get('description', hotel.description)
        hotel.deposit_percentage = payload.get('deposit_percentage', hotel.deposit_percentage)
        hotel.cancellation_free_days = payload.get('cancellation_free_days', hotel.cancellation_free_days)
        hotel.save()
        return JsonResponse({'message': 'Hotel updated.'})


@require_http_methods(['GET', 'POST'])
@vendor_required
def manage_rooms(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return _json_error('Hotel not found.', status=404)
        
    if request.method == 'GET':
        rooms = hotel.room_types.all()
        return JsonResponse({'rooms': [{
            'id': r.id,
            'name': r.name,
            'price': r.base_price,
            'capacity': r.capacity,
            'available_rooms': r.total_rooms,
            'features': r.features
        } for r in rooms]})
        
    try:
        payload = _parse_json_body(request)
    except ValueError as e:
        return _json_error(str(e))
        
    # POST to create new room
    room = RoomType.objects.create(
        hotel=hotel,
        name=text(payload.get('name', ''), 'name', maximum=255),
        base_price=integer(payload.get('price'), 'price'),
        capacity=integer(payload.get('capacity', 2), 'capacity', maximum=24),
        total_rooms=integer(payload.get('available_rooms', 1), 'available_rooms', minimum=0, maximum=10000),
        features=payload.get('features', [])
    )
    return JsonResponse({'message': 'Room created.', 'id': room.id})


@require_http_methods(['PUT', 'DELETE'])
@vendor_required
def manage_room_detail(request, user, room_id: int):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return _json_error('Hotel not found.', status=404)
        
    with transaction.atomic():
        InventoryService().lock_hotel(hotel.id, approved=False)
        room = get_object_or_404(RoomType, id=room_id, hotel=hotel)
        if request.method == 'DELETE':
            if room.hold_lines.exists() or room.bookingroom_set.exists():
                raise BookingError('Loại phòng đã có lịch sử giữ/đặt. Hãy khóa bán trên lịch tồn phòng.', status=409)
            room.delete()
            return JsonResponse({'message': 'Room deleted.'})
        payload = _parse_json_body(request)
        available = integer(payload.get('available_rooms', room.total_rooms), 'available_rooms', minimum=0, maximum=10000)
        if available < room.total_rooms:
            days = InventoryService().calendar(hotel, timezone.localdate(), timezone.localdate() + timedelta(days=396))[room.id]
            if any(day['occupied_rooms'] > available for day in days):
                raise BookingError('Không thể giảm số phòng xuống dưới số đang giữ/đã đặt.', status=409)
        room.name = text(payload.get('name', room.name), 'name', maximum=255)
        room.base_price = integer(payload.get('price', room.base_price), 'price')
        room.capacity = integer(payload.get('capacity', room.capacity), 'capacity', maximum=24)
        room.total_rooms = available
        features = payload.get('features', room.features)
        if not isinstance(features, list) or any(not isinstance(item, str) for item in features):
            raise BookingError('Tiện nghi phòng phải là danh sách chuỗi.')
        room.features = features
        room.save()
    
    return JsonResponse({'message': 'Room updated.'})


@require_http_methods(['GET'])
@vendor_required
def list_bookings(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return JsonResponse({'bookings': []})
        
    bookings = Booking.objects.filter(hotel=hotel).prefetch_related('rooms', 'review').order_by('-created_at')
    return JsonResponse({'bookings': [b.to_summary() for b in bookings]})


@require_http_methods(['PUT'])
@vendor_required
def update_booking_status(request, user, booking_id: str):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return _json_error('Hotel not found.', status=404)
        
    get_object_or_404(Booking, booking_id=booking_id, hotel=hotel)
    payload = _parse_json_body(request)
    result = BookingService().transition(booking_id, user, payload.get('status'), reason=payload.get('reason', ''))
    return JsonResponse({'message': 'Booking status updated.', 'status': result['status']})


@require_http_methods(['GET', 'PUT'])
@vendor_required
def manage_inventory(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if hotel is None:
        raise BookingError('Không tìm thấy khách sạn.', status=404)
    inventory = InventoryService()
    if request.method == 'PUT':
        return JsonResponse(inventory.update_day(hotel.id, _parse_json_body(request)))
    from datetime import date
    try:
        start = date.fromisoformat(request.GET.get('start', timezone.localdate().isoformat()))
        days = int(request.GET.get('days', 30))
    except (ValueError, TypeError):
        raise BookingError('Khoảng ngày không hợp lệ.') from None
    if not 1 <= days <= 90 or not timezone.localdate() <= start <= timezone.localdate() + timedelta(days=365):
        raise BookingError('Chọn lịch từ 1 đến 90 ngày, trong 365 ngày tới.')
    return JsonResponse({'rooms': inventory.calendar(hotel, start, start + timedelta(days=days))})


@require_http_methods(['PUT'])
@vendor_required
def manage_inventory_prices(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if hotel is None:
        raise BookingError('Không tìm thấy khách sạn.', status=404)
    return JsonResponse(InventoryService().update_prices(hotel.pk, _parse_json_body(request), owner_id=user.pk))


# --- EXTRANET FEATURES ---

@require_http_methods(['GET'])
@vendor_required
def get_reviews(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return JsonResponse({'reviews': []})
        
    reviews = Review.objects.filter(hotel=hotel).order_by('-created_at')
    return JsonResponse({'reviews': [{
        'id': r.id,
        'customer_name': r.customer_name,
        'rating': r.rating,
        'content': r.content,
        'reply': r.reply,
        'status': r.status,
        'created_at': r.created_at.isoformat()
    } for r in reviews]})

@require_http_methods(['POST'])
@vendor_required
def reply_review(request, user, review_id: int):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return _json_error('Hotel not found.', status=404)
        
    review = get_object_or_404(Review, id=review_id, hotel=hotel)
    
    try:
        payload = _parse_json_body(request)
    except ValueError as e:
        return _json_error(str(e))
        
    reply_content = payload.get('reply', '').strip()
    if not reply_content:
        return _json_error('Reply content cannot be empty.', status=400)
        
    review.reply = reply_content
    review.status = Review.STATUS_REPLIED
    review.save()
    
    return JsonResponse({'message': 'Reply submitted successfully.'})

PROMOTION_EDITABLE_FIELDS = frozenset({
    'code', 'name', 'discount_type', 'discount_value', 'min_nights', 'min_subtotal',
    'start_date', 'end_date', 'stay_start_date', 'stay_end_date', 'usage_limit', 'per_user_limit', 'guest_scope', 'is_active',
})


def _serialize_promotion(promotion, *, reserved_count=0):
    return {
        'id': promotion.id,
        'code': promotion.code,
        'name': promotion.name,
        'discount_type': promotion.discount_type,
        'discount_value': promotion.discount_value,
        'min_nights': promotion.min_nights,
        'min_subtotal': promotion.min_subtotal,
        'stay_start_date': promotion.stay_start_date.isoformat() if promotion.stay_start_date else None,
        'stay_end_date': promotion.stay_end_date.isoformat() if promotion.stay_end_date else None,
        'start_date': promotion.start_date.isoformat() if promotion.start_date else None,
        'end_date': promotion.end_date.isoformat() if promotion.end_date else None,
        'usage_count': promotion.usage_count,
        'usage_limit': promotion.usage_limit,
        'per_user_limit': promotion.per_user_limit,
        'guest_scope': promotion.guest_scope,
        'reserved_count': reserved_count,
        'remaining_uses': (None if promotion.usage_limit is None
                           else max(0, promotion.usage_limit - promotion.usage_count - reserved_count)),
        'is_active': promotion.is_active,
    }


def _promotion_values(payload):
    code = text(payload.get('code'), 'code', maximum=50)
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', code):
        raise BookingError('Mã khuyến mãi không hợp lệ.', fields={'code': 'Chỉ dùng chữ cái, số, dấu gạch ngang hoặc gạch dưới.'})
    code = code.upper()
    name = text(payload.get('name'), 'name', maximum=255)
    discount_type = payload.get('discount_type', Promotion.TYPE_PERCENTAGE)
    if not isinstance(discount_type, str) or discount_type not in {Promotion.TYPE_PERCENTAGE, Promotion.TYPE_FIXED}:
        raise BookingError('Loại giảm giá không hợp lệ.', fields={'discount_type': 'Chọn giảm theo phần trăm hoặc số tiền.'})
    discount_value = integer(payload.get('discount_value'), 'discount_value', minimum=1,
                              maximum=100 if discount_type == Promotion.TYPE_PERCENTAGE else 1_000_000_000)
    min_nights = integer(payload.get('min_nights', 1), 'min_nights', minimum=1, maximum=30)
    min_subtotal = integer(payload.get('min_subtotal', 0), 'min_subtotal', minimum=0, maximum=1_000_000_000)
    usage_limit = payload.get('usage_limit')
    if usage_limit is not None:
        usage_limit = integer(usage_limit, 'usage_limit', minimum=1, maximum=1_000_000)
    per_user_limit = payload.get('per_user_limit')
    if per_user_limit is not None:
        per_user_limit = integer(per_user_limit, 'per_user_limit', minimum=1, maximum=1_000_000)
    guest_scope = payload.get('guest_scope', Promotion.GUEST_ALL)
    if not isinstance(guest_scope, str) or guest_scope not in {choice[0] for choice in Promotion.GUEST_SCOPE_CHOICES}:
        raise BookingError('Đối tượng khách áp dụng không hợp lệ.',
            fields={'guest_scope': 'Chọn tất cả khách, khách mới hoặc khách quay lại.'})

    def promotion_date(field, *, optional=False):
        value = payload.get(field)
        if optional and value is None:
            return None
        try:
            parsed = date.fromisoformat(value)
            if parsed.isoformat() != value:
                raise ValueError
            return parsed
        except (TypeError, ValueError):
            raise BookingError('Ngày khuyến mãi không hợp lệ.', fields={field: 'Dùng định dạng YYYY-MM-DD.'}) from None

    start_date = promotion_date('start_date')
    end_date = promotion_date('end_date')
    if end_date < start_date:
        raise BookingError('Khoảng thời gian không hợp lệ.', fields={'end_date': 'Ngày kết thúc phải bằng hoặc sau ngày bắt đầu.'})
    stay_start_date = promotion_date('stay_start_date', optional=True)
    stay_end_date = promotion_date('stay_end_date', optional=True)
    if stay_start_date is not None and stay_end_date is not None and stay_end_date <= stay_start_date:
        raise BookingError('Khoảng ngày lưu trú không hợp lệ.',
            fields={'stay_end_date': 'Ngày trả phòng muộn nhất phải sau ngày nhận phòng sớm nhất.'})
    is_active = payload.get('is_active', True)
    if not isinstance(is_active, bool):
        raise BookingError('Trạng thái khuyến mãi không hợp lệ.', fields={'is_active': 'Cần giá trị bật hoặc tắt.'})
    return {'code': code, 'name': name, 'discount_type': discount_type, 'discount_value': discount_value,
            'min_nights': min_nights, 'min_subtotal': min_subtotal,
            'usage_limit': usage_limit, 'per_user_limit': per_user_limit, 'guest_scope': guest_scope,
            'stay_start_date': stay_start_date, 'stay_end_date': stay_end_date,
            'start_date': start_date, 'end_date': end_date, 'is_active': is_active}


def _promotion_code_exists(hotel, code, *, exclude_id=None):
    promotions = Promotion.objects.filter(hotel=hotel, code__iexact=code)
    if exclude_id is not None:
        promotions = promotions.exclude(pk=exclude_id)
    return promotions.exists()


def _duplicate_promotion_code():
    return BookingError('Mã khuyến mãi đã tồn tại.', fields={'code': 'Hãy chọn một mã khác.'})


@require_http_methods(['GET', 'POST'])
@vendor_required
def manage_promotions(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return _json_error('Hotel not found.', status=404)

    if request.method == 'GET':
        with transaction.atomic():
            # Keep usage_count and current hold claims in one snapshot of hotel-locked writes.
            hotel = InventoryService().lock_hotel(hotel.pk, approved=False)
            if hotel.owner_id != user.pk:
                return _json_error('Hotel not found.', status=404)
            reserved = promotion_hold_counts(hotel.pk)
            promotions = Promotion.objects.filter(hotel=hotel).order_by('-created_at', '-pk')
            return JsonResponse({'promotions': [_serialize_promotion(promotion, reserved_count=reserved.get(promotion.pk, 0))
                                                for promotion in promotions]})

    values = _promotion_values(_parse_json_body(request))
    with transaction.atomic():
        # Checkout takes the same property lock before reading a promotion snapshot.
        hotel = get_object_or_404(Hotel.objects.select_for_update(), pk=hotel.pk, owner=user)
        if _promotion_code_exists(hotel, values['code']):
            raise _duplicate_promotion_code()
        try:
            with transaction.atomic():
                promo = Promotion.objects.create(hotel=hotel, **values)
        except IntegrityError:
            if _promotion_code_exists(hotel, values['code']):
                raise _duplicate_promotion_code() from None
            raise
    return JsonResponse({'message': 'Promotion created.', 'id': promo.id})


@require_http_methods(['DELETE', 'PATCH'])
@vendor_required
def delete_promotion(request, user, promo_id: int):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return _json_error('Hotel not found.', status=404)

    with transaction.atomic():
        hotel = get_object_or_404(Hotel.objects.select_for_update(), pk=hotel.pk, owner=user)
        promo = get_object_or_404(Promotion, id=promo_id, hotel=hotel)
        if request.method == 'DELETE':
            promo.delete()
            return JsonResponse({'message': 'Promotion deleted.'})

        payload = _parse_json_body(request)
        unknown_fields = payload.keys() - PROMOTION_EDITABLE_FIELDS
        if not payload or unknown_fields:
            raise BookingError('Chỉ cập nhật các trường khuyến mãi được phép.',
                fields={field: 'Không được cập nhật trường này.' for field in sorted(unknown_fields)}
                       or {'promotion': 'Cần ít nhất một trường cần cập nhật.'})
        current = _serialize_promotion(promo)
        merged = {field: current[field] for field in PROMOTION_EDITABLE_FIELDS}
        values = _promotion_values({**merged, **payload})
        if _promotion_code_exists(hotel, values['code'], exclude_id=promo.pk):
            raise _duplicate_promotion_code()
        try:
            with transaction.atomic():
                for field, value in values.items():
                    setattr(promo, field, value)
                promo.save(update_fields=list(values))
        except IntegrityError:
            if _promotion_code_exists(hotel, values['code'], exclude_id=promo.pk):
                raise _duplicate_promotion_code() from None
            raise
        reserved = promotion_hold_counts(hotel.pk).get(promo.pk, 0)
        return JsonResponse({'message': 'Promotion updated.', 'id': promo.id,
                             'promotion': _serialize_promotion(promo, reserved_count=reserved)})

@require_http_methods(['GET'])
@vendor_required
def get_finance(request, user):
    hotel = getattr(user, 'owned_hotel', None)
    if not hotel:
        return JsonResponse({'available_balance': 0, 'total_revenue': 0, 'transactions': [], 'payouts_enabled': False, 'collection_method': 'pay_at_hotel'})
    
    total_revenue = Booking.objects.filter(hotel=hotel, status=Booking.STATUS_COMPLETED).aggregate(Sum('total'))['total__sum'] or 0
    
    transactions = Transaction.objects.filter(hotel=hotel).order_by('-created_at')
    
    return JsonResponse({
        'available_balance': 0,
        'payouts_enabled': False,
        'collection_method': 'pay_at_hotel',
        'total_revenue': total_revenue,
        'transactions': [{
            'id': t.id,
            'transaction_id': t.transaction_id,
            'type': t.type,
            'amount': t.amount,
            'commission_fee': t.commission_fee,
            'net_amount': t.net_amount,
            'description': t.description,
            'status': t.status,
            'created_at': t.created_at.isoformat()
        } for t in transactions]
    })

@require_http_methods(['GET', 'PUT'])
@vendor_required
def manage_settings(request, user):
    setting, created = VendorSetting.objects.get_or_create(user=user)
    
    if request.method == 'GET':
        return JsonResponse({'settings': {
            'company_name': setting.company_name,
            'tax_id': setting.tax_id,
            'bank_name': setting.bank_name,
            'bank_branch': setting.bank_branch,
            'account_name': setting.account_name,
            'account_number': setting.account_number,
        }})
        
    try:
        payload = _parse_json_body(request)
    except ValueError as e:
        return _json_error(str(e))
        
    setting.company_name = payload.get('company_name', setting.company_name)
    setting.tax_id = payload.get('tax_id', setting.tax_id)
    setting.bank_name = payload.get('bank_name', setting.bank_name)
    setting.bank_branch = payload.get('bank_branch', setting.bank_branch)
    setting.account_name = payload.get('account_name', setting.account_name)
    setting.account_number = payload.get('account_number', setting.account_number)
    setting.save()
    
    return JsonResponse({'message': 'Settings updated successfully.'})

@require_http_methods(['GET', 'POST'])
@vendor_required
def manage_withdrawals(request, user):
    if request.method == 'POST':
        return _json_error('Chức năng chi trả chưa mở. Khách thanh toán trực tiếp tại khách sạn.', status=403, code='payouts_unavailable')
    if request.method == 'GET':
        from app.models import WithdrawalRequest
        withdrawals = WithdrawalRequest.objects.filter(vendor=user).order_by('-created_at')
        return JsonResponse({'withdrawals': [{
            'id': w.id,
            'amount': w.amount,
            'status': w.status,
            'bank_name': w.bank_name,
            'account_number': w.account_number,
            'account_name': w.account_name,
            'created_at': w.created_at.isoformat(),
            'processed_at': w.processed_at.isoformat() if w.processed_at else None
        } for w in withdrawals]})
