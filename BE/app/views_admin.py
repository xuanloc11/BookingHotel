import json
from functools import wraps
from datetime import datetime, timedelta

from django.http import HttpRequest, JsonResponse
from django.views.decorators.http import require_http_methods
from django.db.models import Sum, Count, Q
from django.db.models.functions import TruncMonth, TruncDay
from django.contrib.auth import get_user_model
from django.shortcuts import get_object_or_404
from django.db import transaction

from app.models import Profile, Hotel, Booking
from app.views import _get_authenticated_user, _json_error, _parse_json_body, api_errors
from app.services.booking_service import BookingService

User = get_user_model()


def _is_admin(user) -> bool:
    if not user:
        return False
    if user.is_superuser:
        return True
    profile = Profile.objects.filter(user=user).first()
    return profile and profile.role == Profile.ROLE_ADMIN


def admin_required(view_func):
    @wraps(view_func)
    @api_errors
    def wrapper(request: HttpRequest, *args, **kwargs):
        user = _get_authenticated_user(request)
        if not user or not _is_admin(user):
            return _json_error('Admin authentication required.', status=403)
        return view_func(request, user, *args, **kwargs)
    return wrapper


@require_http_methods(['GET'])
@admin_required
def dashboard_stats(request, user):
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

    bookings = Booking.objects.all()
    filtered_bookings = bookings
    if start_date:
        filtered_bookings = filtered_bookings.filter(created_at__gte=start_date)
    if period == 'custom':
        filtered_bookings = filtered_bookings.filter(created_at__lte=end_date)

    total_users = User.objects.count()
    total_hotels = Hotel.objects.count()
    total_bookings = filtered_bookings.count()
    total_revenue = filtered_bookings.filter(status=Booking.STATUS_COMPLETED).aggregate(Sum('total'))['total__sum'] or 0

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
            chart_data.append({
                'name': stat['period_group'].strftime(format_str),
                'revenue': int((stat['revenue'] or 0) * 0.15),
                'bookings': stat['bookings_count']
            })

    return JsonResponse({
        'total_users': total_users,
        'total_hotels': total_hotels,
        'total_bookings': total_bookings,
        'total_revenue': int(total_revenue * 0.15),
        'recent_bookings': recent_bookings,
        'chart_data': chart_data,
    })


@require_http_methods(['GET', 'POST'])
@admin_required
def list_users(request, user):
    if request.method == 'GET':
        users = User.objects.all().order_by('-date_joined')
        user_list = []
        for u in users:
            profile = getattr(u, 'profile', None)
            user_list.append({
                'id': u.id,
                'email': u.email,
                'full_name': profile.full_name if profile else (u.get_full_name() or u.email),
                'role': profile.role if profile else ('admin' if u.is_superuser else 'customer'),
                'date_joined': u.date_joined.isoformat() if u.date_joined else None,
                'is_superuser': u.is_superuser,
                'is_active': u.is_active,
            })
        return JsonResponse({'users': user_list})

    if request.method == 'POST':
        try:
            payload = _parse_json_body(request)
        except ValueError as e:
            return _json_error(str(e))
            
        email = payload.get('email')
        password = payload.get('password')
        full_name = payload.get('full_name')
        role = payload.get('role', Profile.ROLE_CUSTOMER)
        
        if not email or not password or not full_name:
            return _json_error('Email, password and full_name are required.', status=400)
            
        if User.objects.filter(email=email).exists():
            return _json_error('A user with that email already exists.', status=400)
            
        new_user = User.objects.create_user(username=email, email=email, password=password)
        if role == Profile.ROLE_ADMIN:
            new_user.is_superuser = True
            new_user.save()
            
        Profile.objects.create(user=new_user, full_name=full_name, role=role)
        return JsonResponse({'message': 'User created successfully.', 'id': new_user.id})


@require_http_methods(['GET'])
@admin_required
def list_hotels(request, user):
    hotels = Hotel.objects.all().order_by('-created_at')
    hotel_list = []
    for h in hotels:
        owner_name = getattr(h.owner.profile, 'full_name', h.owner.email) if h.owner and hasattr(h.owner, 'profile') else 'Unknown'
        hotel_list.append({
            'id': h.id,
            'name': h.name,
            'province': h.province,
            'price_per_night': h.price_per_night,
            'rating': h.rating,
            'owner_name': owner_name,
            'owner_email': h.owner.email if h.owner else '',
            'created_at': h.created_at.isoformat() if h.created_at else None,
        })
    return JsonResponse({'hotels': hotel_list})


@require_http_methods(['PUT', 'DELETE'])
@admin_required
@transaction.atomic
def manage_user(request, user, user_id: int):
    target_user = get_object_or_404(User, id=user_id)
    
    # Prevent admins from deleting or demoting themselves
    if request.method == 'DELETE':
        if target_user.id == user.id:
            return _json_error('You cannot delete your own account.', status=400)
        target_user.is_active = False
        target_user.save(update_fields=['is_active'])
        Hotel.objects.filter(owner=target_user).update(status=Hotel.STATUS_REJECTED)
        return JsonResponse({'message': 'Tài khoản đã được vô hiệu hóa; lịch sử được giữ nguyên.'})
        
    if request.method == 'PUT':
        try:
            payload = _parse_json_body(request)
        except ValueError as e:
            return _json_error(str(e))
            
        role = payload.get('role')
        is_active = payload.get('is_active')
        email = payload.get('email')
        full_name = payload.get('full_name')
        password = payload.get('password')
        
        if is_active is not None:
            if target_user.id == user.id and not is_active:
                return _json_error('You cannot disable your own account.', status=400)
            target_user.is_active = is_active
            
        if email:
            if email != target_user.email and User.objects.filter(email=email).exists():
                return _json_error('Email is already in use by another account.', status=400)
            target_user.email = email
            target_user.username = email
            
        if password:
            target_user.set_password(password)
            
        target_user.save()
        
        if full_name or role is not None:
            profile, _ = Profile.objects.get_or_create(user=target_user)
            if full_name:
                profile.full_name = full_name
            if role is not None and role in [Profile.ROLE_CUSTOMER, Profile.ROLE_VENDOR, Profile.ROLE_ADMIN]:
                if target_user.id == user.id and role != Profile.ROLE_ADMIN:
                    return _json_error('You cannot demote your own account.', status=400)
                profile.role = role
                if role == Profile.ROLE_ADMIN:
                    target_user.is_superuser = True
                else:
                    target_user.is_superuser = False
                target_user.save()
            profile.save()
            
        return JsonResponse({'message': 'User updated successfully.'})

@require_http_methods(['DELETE'])
@admin_required
def manage_hotel(request, user, hotel_id: int):
    hotel = get_object_or_404(Hotel, id=hotel_id)
    hotel.status = Hotel.STATUS_REJECTED
    hotel.save()
    return JsonResponse({'message': 'Hotel deleted successfully.'})

@require_http_methods(['GET'])
@admin_required
def list_bookings(request, user):
    bookings = Booking.objects.all().prefetch_related('rooms', 'review').order_by('-created_at')
    return JsonResponse({'bookings': [b.to_summary() for b in bookings]})

@require_http_methods(['GET'])
@admin_required
def list_approvals(request, user):
    hotels = Hotel.objects.filter(status=Hotel.STATUS_PENDING).order_by('-created_at')
    hotel_list = []
    for h in hotels:
        owner_name = getattr(h.owner.profile, 'full_name', h.owner.email) if h.owner and hasattr(h.owner, 'profile') else 'Unknown'
        setting = getattr(h.owner, 'vendor_setting', None) if h.owner else None
        
        hotel_list.append({
            'id': h.id,
            'name': h.name,
            'owner_name': owner_name,
            'owner_email': h.owner.email if h.owner else '',
            'company_name': setting.company_name if setting else '',
            'tax_id': setting.tax_id if setting else '',
            'created_at': h.created_at.isoformat() if h.created_at else None,
            'status': h.status,
        })
    return JsonResponse({'approvals': hotel_list})

@require_http_methods(['PUT'])
@admin_required
def update_approval_status(request, user, hotel_id: int):
    hotel = get_object_or_404(Hotel, id=hotel_id)
    try:
        payload = _parse_json_body(request)
    except ValueError as e:
        return _json_error(str(e))
        
    status = payload.get('status')
    if status in [Hotel.STATUS_APPROVED, Hotel.STATUS_REJECTED]:
        hotel.status = status
        hotel.save()
        return JsonResponse({'message': f'Hotel status updated to {status}.'})
    return _json_error('Invalid status.', status=400)

@require_http_methods(['GET'])
@admin_required
def list_withdrawals(request, user):
    from app.models import WithdrawalRequest
    withdrawals = WithdrawalRequest.objects.all().order_by('-created_at')
    data = []
    for w in withdrawals:
        data.append({
            'id': w.id,
            'vendor_name': getattr(w.vendor.profile, 'full_name', w.vendor.email) if hasattr(w.vendor, 'profile') else w.vendor.email,
            'amount': w.amount,
            'status': w.status,
            'bank_name': w.bank_name,
            'account_number': w.account_number,
            'account_name': w.account_name,
            'created_at': w.created_at.isoformat(),
            'processed_at': w.processed_at.isoformat() if w.processed_at else None
        })
    return JsonResponse({'withdrawals': data, 'payouts_enabled': False})

@require_http_methods(['POST'])
@admin_required
def approve_withdrawal(request, user, withdrawal_id: int):
    return _json_error('Chức năng chi trả chưa mở trong giai đoạn thanh toán tại khách sạn.', status=403, code='payouts_unavailable')

@require_http_methods(['POST'])
@admin_required
def reject_withdrawal(request, user, withdrawal_id: int):
    return _json_error('Chức năng chi trả chưa mở trong giai đoạn thanh toán tại khách sạn.', status=403, code='payouts_unavailable')

@require_http_methods(['PUT'])
@admin_required
def cancel_booking_admin(request, user, booking_id: str):
    data = _parse_json_body(request) if request.body else {}
    return JsonResponse(BookingService().transition(booking_id, user, Booking.STATUS_CANCELLED, reason=data.get('reason', '')))

@require_http_methods(['PUT'])
@admin_required
def update_booking_status_admin(request, user, booking_id: str):
    data = _parse_json_body(request)
    if not data:
        return _json_error('Invalid JSON payload.', status=400)
        
    status = data.get('status')
    if status not in [Booking.STATUS_NO_SHOW, Booking.STATUS_RELOCATED]:
        return _json_error('Trạng thái không hợp lệ (chỉ hỗ trợ no_show, relocated).', status=400)
        
    return JsonResponse(BookingService().transition(booking_id, user, status, reason=data.get('reason', '')))
