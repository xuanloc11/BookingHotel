from functools import wraps
import json

from django.contrib.auth import get_user_model, login as auth_login, logout as auth_logout
from django.db import connection, IntegrityError, transaction
from django.db.models import CharField, Exists, OuterRef, Q
from django.db.models.functions import Cast, Trim
from django.http import HttpResponse, JsonResponse
from django.middleware.csrf import get_token
from django.utils import timezone
from django.utils.http import urlsafe_base64_decode
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.http import require_GET, require_http_methods

from app.models import Hotel, NewsletterSubscription, Profile
from app.services.auth_service import AuthService, normalized_email, verification_tokens
from app.services.auth_throttle import check_auth_rate
from app.services.booking_service import BookingService
from app.services.booking_validation import text
from app.services.email_service import EmailService
from app.services.errors import BookingError
from app.services.hotel_service import HotelService

hotel_service = HotelService()
auth_service = AuthService()
booking_service = BookingService()


def _json_error(message, status=400, details=None, *, code='invalid_request', fields=None):
    payload = {'detail': message, 'code': code}
    if details is not None:
        payload['details'] = details
    if fields:
        payload['fields'] = fields
    return JsonResponse(payload, status=status)


def api_errors(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        try:
            return view(*args, **kwargs)
        except BookingError as error:
            return _json_error(str(error), error.status, code=error.code, fields=error.fields)
    return wrapped


def _parse_json_body(request):
    if request.content_type != 'application/json':
        raise BookingError('Nội dung yêu cầu phải dùng application/json.', status=415)
    try:
        payload = json.loads(request.body.decode('utf-8'))
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise BookingError('Nội dung JSON không hợp lệ.') from None
    if not isinstance(payload, dict):
        raise BookingError('Nội dung yêu cầu phải là JSON object.')
    return payload


def _get_authenticated_user(request):
    return request.user if request.user.is_authenticated and request.user.is_active else None


def _require_user(request):
    user = _get_authenticated_user(request)
    if user is None:
        raise BookingError('Vui lòng đăng nhập.', code='authentication_required', status=401)
    return user


def _serialize_user(user):
    profile, _ = Profile.objects.get_or_create(user=user, defaults={'full_name': user.get_full_name() or user.email})
    return {'id': user.id, 'email': user.email, 'full_name': profile.full_name, 'phone': profile.phone,
            'role': 'admin' if user.is_superuser else profile.role, 'avatar_url': profile.avatar_url,
            'pending_email': profile.pending_email, 'date_joined': user.date_joined.isoformat()}


def csrf_failure(request, reason=''):
    return _json_error('Phiên bảo mật đã thay đổi. Vui lòng tải lại trang và thử lại.', status=403, code='csrf_failed')


@require_GET
def health_check(request):
    return JsonResponse({'status': 'ok', 'service': 'booking-hotel-be',
                         'features': {'payment_methods': ['pay_at_hotel'], 'vendor_payouts': False}})


@require_GET
def readiness_check(request):
    try:
        connection.ensure_connection()
    except Exception:
        return JsonResponse({'status': 'unavailable'}, status=503)
    return JsonResponse({'status': 'ok'})


@ensure_csrf_cookie
@require_GET
def get_csrf_token(request):
    return JsonResponse({'csrf_token': get_token(request)})


@require_GET
@api_errors
def seo_hotels(request):
    def cursor_number(key, default, maximum=None):
        value = request.GET.get(key)
        if value is None:
            return default
        if not value or not value.isascii() or not value.isdecimal():
            raise BookingError(f'Tham số {key} phải là số nguyên không âm.', fields={key: 'Giá trị không hợp lệ.'})
        # IDs cannot exceed a signed bigint; larger cursors still mean an empty page.
        digits = value.lstrip('0') or '0'
        number = int(digits) if len(digits) <= 19 else 2 ** 63
        if maximum is not None and not 1 <= number <= maximum:
            raise BookingError(f'Tham số {key} phải từ 1 đến {maximum}.', fields={key: 'Giá trị không hợp lệ.'})
        return min(number, 2 ** 63 - 1)

    after_id = cursor_number('after_id', 0)
    limit = cursor_number('limit', 500, maximum=500)
    shadowing_hotels = Hotel.objects.filter(
        status=Hotel.STATUS_APPROVED,
        slug=Cast(OuterRef('pk'), output_field=CharField()),
    )
    hotels = Hotel.objects.filter(status=Hotel.STATUS_APPROVED, pk__gt=after_id).alias(
        seo_fallback_shadowed=Exists(shadowing_hotels), seo_trimmed_slug=Trim('slug'),
    ).exclude(
        (Q(slug__isnull=True) | Q(seo_trimmed_slug='')) & Q(seo_fallback_shadowed=True),
    ).order_by('pk').values('id', 'slug', 'updated_at')
    rows = list(hotels[:limit + 1])
    page = rows[:limit]
    results = [{
        'id': row['id'],
        'slug': row['slug'] if row['slug'] and row['slug'].strip() else str(row['id']),
        'updated_at': row['updated_at'].isoformat(),
    } for row in page]
    return JsonResponse({'results': results, 'next_after_id': page[-1]['id'] if len(rows) > limit else None})


@require_GET
@api_errors
def hotel_list(request):
    def number(key, default=None):
        value = request.GET.get(key)
        if value is None or value == '':
            return default
        try:
            return int(value)
        except ValueError:
            raise BookingError(f'Bộ lọc {key} không hợp lệ.') from None
    try:
        rating = float(request.GET['starRating']) if request.GET.get('starRating') else None
    except ValueError:
        raise BookingError('Bộ lọc đánh giá không hợp lệ.') from None
    page = number('page')
    page_size = number('pageSize')
    limit = number('limit')
    hotels = hotel_service.search_hotels(limit=limit, location=request.GET.get('location'),
        price_min=number('priceMin'), price_max=number('priceMax'), star_rating=rating, stars=number('stars'),
        amenities=request.GET.getlist('amenities'), sort_by=request.GET.get('sortBy'),
        check_in=request.GET.get('checkIn'), check_out=request.GET.get('checkOut'), rooms_needed=number('rooms', 1),
        page=page, page_size=page_size)
    return JsonResponse(hotels)


@require_GET
def hotel_detail(request, hotel_id):
    hotel = hotel_service.get_hotel_details(hotel_id)
    return JsonResponse(hotel) if hotel else _json_error('Không tìm thấy khách sạn.', status=404)


@require_GET
@api_errors
def hotel_availability(request, hotel_id):
    room_id = request.GET.get('room_type_id')
    if room_id and not room_id.isdigit():
        raise BookingError('Loại phòng không hợp lệ.')
    availability = hotel_service.get_hotel_availability(hotel_id, int(room_id) if room_id else None,
        user_role='member' if _get_authenticated_user(request) else 'guest')
    if not availability and hotel_service.get_hotel_details(hotel_id) is None:
        return _json_error('Không tìm thấy khách sạn.', status=404)
    return JsonResponse({'results': availability})


@require_GET
def province_list(request):
    return JsonResponse({'results': hotel_service.list_provinces()})


@require_http_methods(['POST'])
@api_errors
def register(request):
    payload = _parse_json_body(request)
    check_auth_rate(request, 'register', payload.get('email', ''), limit=10)
    auth_service.register(payload.get('full_name'), payload.get('email'), payload.get('password'), payload.get('password_confirm'))
    return JsonResponse({'message': 'Vui lòng kiểm tra email để xác nhận tài khoản.'}, status=201)


@require_http_methods(['POST'])
@api_errors
def verify_email(request):
    payload = _parse_json_body(request)
    check_auth_rate(request, 'verify-email', limit=30)
    try:
        uid = urlsafe_base64_decode(payload.get('uid')).decode()
        valid_uid = uid.isdigit() and len(uid) <= 19 and 0 < int(uid) < 2 ** 63
    except (TypeError, ValueError, UnicodeDecodeError):
        valid_uid = False
    with transaction.atomic():
        user = get_user_model().objects.select_for_update().filter(pk=uid).first() if valid_uid else None
        token = payload.get('token')
        if user is None or not isinstance(token, str) or not verification_tokens.check_token(user, token):
            raise BookingError('Link xác nhận không hợp lệ hoặc đã hết hạn.')
        profile = Profile.objects.get(user=user)
        if not user.is_active and (profile.email_verified_at or profile.pending_email):
            raise BookingError('Tài khoản đang bị khóa. Vui lòng liên hệ hỗ trợ.', status=403)
        if profile.pending_email:
            try:
                with transaction.atomic():
                    user.email = user.username = profile.pending_email
                    user.save(update_fields=['email', 'username'])
            except IntegrityError:
                raise BookingError('Email này đã được sử dụng. Vui lòng chọn lại trong hồ sơ.') from None
        elif user.is_active:
            raise BookingError('Email đã được xác nhận trước đó.')
        profile.email_verified_at = timezone.now()
        profile.pending_email = ''
        profile.save(update_fields=['email_verified_at', 'pending_email'])
        user.is_active = True
        user.save(update_fields=['is_active'])
    return JsonResponse({'message': 'Xác nhận email thành công. Bạn có thể đăng nhập.'})


@require_http_methods(['POST'])
@api_errors
def login(request):
    payload = _parse_json_body(request)
    check_auth_rate(request, 'login', payload.get('email', ''), limit=20)
    result = auth_service.login(payload.get('email'), payload.get('password'))
    auth_login(request, result.user)
    response = JsonResponse({'user': _serialize_user(result.user)})
    response.delete_cookie('booking_access_token')
    return response


@require_http_methods(['POST'])
@api_errors
def forgot_password(request):
    payload = _parse_json_body(request)
    check_auth_rate(request, 'password-reset', payload.get('email', ''), limit=10)
    return JsonResponse({'detail': auth_service.reset_password(payload.get('email'))})


@require_http_methods(['POST'])
@api_errors
def reset_password_confirm(request):
    payload = _parse_json_body(request)
    check_auth_rate(request, 'password-reset-confirm', limit=20)
    if not auth_service.confirm_reset_password(payload.get('uid'), payload.get('token'), payload.get('new_password')):
        raise BookingError('Đường dẫn không hợp lệ hoặc đã hết hạn.')
    return JsonResponse({'message': 'Đặt lại mật khẩu thành công. Vui lòng đăng nhập lại.'})


@require_http_methods(['POST'])
def logout(request):
    auth_service.logout(_get_authenticated_user(request))
    auth_logout(request)
    response = HttpResponse(status=204)
    response.delete_cookie('booking_access_token')
    return response


@require_http_methods(['GET', 'PATCH'])
@api_errors
def current_user(request):
    user = _require_user(request)
    if request.method == 'PATCH':
        payload = _parse_json_body(request)
        with transaction.atomic():
            profile, _ = Profile.objects.get_or_create(user=user)
            for field, maximum in [('full_name', 255), ('phone', 30)]:
                if field in payload:
                    setattr(profile, field, text(payload[field], field, maximum=maximum, required=field == 'full_name'))
            profile.save(update_fields=['full_name', 'phone'])
            if 'email' in payload:
                check_auth_rate(request, 'email-change', limit=10)
                auth_service.request_email_change(user, payload['email'])
    return JsonResponse(_serialize_user(user))


@require_http_methods(['POST'])
@api_errors
def create_quote(request):
    user = _require_user(request)
    check_auth_rate(request, 'quote', str(user.pk), limit=120)
    return JsonResponse(booking_service.create_quote(_parse_json_body(request), user), status=201)


@require_http_methods(['POST'])
@api_errors
def create_booking(request):
    result = booking_service.create_booking(_parse_json_body(request), _require_user(request))
    return JsonResponse(result.payload, status=201 if result.created else 200)


@require_http_methods(['POST'])
@api_errors
def create_booking_review(request, booking_id):
    return JsonResponse(booking_service.create_review(booking_id, _parse_json_body(request), _require_user(request)), status=201)


@require_http_methods(['POST'])
@api_errors
def create_room_hold(request):
    return JsonResponse(booking_service.create_room_hold(_parse_json_body(request), _require_user(request)), status=201)


@require_http_methods(['GET', 'DELETE'])
@api_errors
def release_room_hold(request, hold_id):
    if request.method == 'GET':
        return JsonResponse(booking_service.get_room_hold(hold_id, _require_user(request)))
    booking_service.release_hold(hold_id, _require_user(request))
    return HttpResponse(status=204)


@require_http_methods(['POST'])
@api_errors
def apply_hold_promotion(request, hold_id):
    user = _require_user(request)
    check_auth_rate(request, 'hold-promotion', str(user.pk), limit=120)
    return JsonResponse(booking_service.apply_hold_promotion(hold_id, _parse_json_body(request), user))


@require_GET
@api_errors
def my_bookings(request):
    return JsonResponse({'results': booking_service.list_user_bookings(_require_user(request))})


@require_GET
@api_errors
def booking_detail(request, booking_id):
    booking = booking_service.get_booking(booking_id, _require_user(request))
    return JsonResponse(booking) if booking else _json_error('Không tìm thấy đơn đặt phòng.', status=404)


@require_GET
@api_errors
def booking_guest_detail(request):
    check_auth_rate(request, 'guest-lookup', limit=10)
    booking_id = text(request.GET.get('booking_id', ''), 'booking_id', maximum=32)
    contact = text(request.GET.get('contact', ''), 'contact', maximum=254)
    booking = booking_service.get_guest_booking(booking_id, contact)
    return JsonResponse(booking) if booking else _json_error('Không tìm thấy đơn hoặc thông tin liên hệ không khớp.', status=404)


@require_http_methods(['POST'])
@api_errors
def cancel_booking(request, booking_id):
    payload = _parse_json_body(request) if request.body else {}
    return JsonResponse(booking_service.transition(booking_id, _require_user(request), 'cancelled',
                        reason=payload.get('reason', ''), customer_action=True))


@require_http_methods(['POST'])
@api_errors
def newsletter_subscribe(request):
    email = normalized_email(_parse_json_body(request).get('email'))
    check_auth_rate(request, 'newsletter', limit=10)
    NewsletterSubscription.objects.update_or_create(email=email, defaults={'is_active': True})
    return JsonResponse({'message': 'Đăng ký nhận bản tin thành công!'})
