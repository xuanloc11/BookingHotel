from datetime import date, timedelta

from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.utils import timezone

from app.services.errors import BookingError


def integer(value, field, minimum=1, maximum=1_000_000_000):
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise BookingError('Giá trị số không hợp lệ.', fields={field: f'Cần số nguyên từ {minimum} đến {maximum}.'})
    return value


def text(value, field, *, maximum, required=True):
    if not isinstance(value, str):
        raise BookingError('Thông tin không hợp lệ.', fields={field: 'Cần một chuỗi ký tự.'})
    value = value.strip()
    if (required and not value) or len(value) > maximum or '\x00' in value:
        raise BookingError('Vui lòng kiểm tra thông tin đã nhập.', fields={field: f'Tối đa {maximum} ký tự.'})
    return value


def stay_dates(check_in, check_out, *, allow_past=False):
    try:
        start = date.fromisoformat(check_in)
        end = date.fromisoformat(check_out)
        if start.isoformat() != check_in or end.isoformat() != check_out:
            raise ValueError
    except (TypeError, ValueError):
        raise BookingError('Ngày nhận/trả phòng không hợp lệ.', fields={'check_in': 'Dùng định dạng YYYY-MM-DD.'}) from None
    if end <= start or (end - start).days > 30:
        raise BookingError('Thời gian lưu trú phải từ 1 đến 30 đêm.', fields={'check_out': 'Ngày trả phòng phải sau ngày nhận phòng.'})
    today = timezone.localdate()
    if not allow_past and (start < today or start > today + timedelta(days=365)):
        raise BookingError('Chọn ngày nhận phòng từ hôm nay đến 365 ngày tới.', fields={'check_in': 'Ngày nhận phòng ngoài khoảng cho phép.'})
    return start, end


def selection(payload):
    if not isinstance(payload, dict):
        raise BookingError('Nội dung yêu cầu phải là JSON object.')
    hotel_id = integer(payload.get('hotel_id'), 'hotel_id')
    start, end = stay_dates(payload.get('check_in'), payload.get('check_out'))
    guests = payload.get('guests')
    if not isinstance(guests, dict):
        raise BookingError('Vui lòng chọn số khách và số phòng.', fields={'guests': 'Thiếu thông tin khách.'})
    guests = {
        'adults': integer(guests.get('adults'), 'guests.adults', maximum=12),
        'children': integer(guests.get('children'), 'guests.children', minimum=0, maximum=12),
        'rooms': integer(guests.get('rooms'), 'guests.rooms', maximum=6),
    }
    rooms = payload.get('room_selections')
    if not isinstance(rooms, list) or not 1 <= len(rooms) <= 6:
        raise BookingError('Vui lòng chọn ít nhất một loại phòng.', fields={'room_selections': 'Chọn từ 1 đến 6 loại phòng.'})
    normalized = []
    seen = set()
    for room in rooms:
        if not isinstance(room, dict):
            raise BookingError('Thông tin loại phòng không hợp lệ.')
        room_id = integer(room.get('room_type_id'), 'room_selections.room_type_id')
        quantity = integer(room.get('quantity'), 'room_selections.quantity', maximum=6)
        if room_id in seen:
            raise BookingError('Mỗi loại phòng chỉ được xuất hiện một lần.')
        seen.add(room_id)
        normalized.append({'room_type_id': room_id, 'quantity': quantity})
    if sum(room['quantity'] for room in normalized) != guests['rooms']:
        raise BookingError('Số phòng đã chọn không khớp tổng số phòng.', fields={'guests.rooms': 'Kiểm tra lại số phòng.'})
    return {'hotel_id': hotel_id, 'check_in': start.isoformat(), 'check_out': end.isoformat(),
            'guests': guests, 'room_selections': sorted(normalized, key=lambda room: room['room_type_id'])}


def customer(payload):
    if not isinstance(payload, dict):
        raise BookingError('Thiếu thông tin người đặt phòng.')
    result = {key: text(payload.get(key, ''), f'customer.{key}', maximum=maximum, required=required)
              for key, maximum, required in (
                  ('first_name', 80, True), ('last_name', 80, True), ('email', 254, True),
                  ('phone', 30, True), ('country', 80, False), ('special_requests', 500, False))}
    try:
        validate_email(result['email'])
    except ValidationError:
        raise BookingError('Địa chỉ email không hợp lệ.', fields={'customer.email': 'Kiểm tra lại email.'}) from None
    result['email'] = result['email'].lower()
    digits = ''.join(character for character in result['phone'] if character.isdigit())
    if len(digits) < 7:
        raise BookingError('Số điện thoại không hợp lệ.', fields={'customer.phone': 'Cần ít nhất 7 chữ số.'})
    return result


def payment(payload):
    if not isinstance(payload, dict) or payload.get('method') != 'pay_at_hotel' or payload.get('provider', 'manual') != 'manual':
        raise BookingError('Hiện chỉ hỗ trợ thanh toán tại khách sạn.', code='payment_method_unavailable', fields={'payment.method': 'Chọn thanh toán tại khách sạn.'})
    return {'method': 'pay_at_hotel', 'provider': 'manual'}
