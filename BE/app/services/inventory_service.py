from collections import defaultdict
from datetime import date, timedelta
from zoneinfo import ZoneInfo

from django.db import transaction
from django.utils import timezone

from app.models import Booking, BookingRoom, Hotel, RoomHold, RoomHoldLine, RoomAvailability, RoomType
from app.services.pricing_engine import pricing_engine
from app.services.booking_validation import integer, stay_dates
from app.services.errors import BookingError, unavailable


def dates_between(start, end):
    for offset in range((end - start).days):
        yield start + timedelta(days=offset)


class InventoryService:
    def lock_hotel(self, hotel_id, *, approved=True):
        # All mutations of a property's allocations take this lock first. At pilot
        # scale this also protects dates that have no daily override row yet.
        hotels = Hotel.objects.select_for_update().filter(pk=hotel_id)
        if approved:
            hotels = hotels.filter(status=Hotel.STATUS_APPROVED)
        hotel = hotels.first()
        if hotel is None:
            raise BookingError('Không tìm thấy khách sạn đang mở bán.', code='hotel_not_found', status=404)
        return hotel

    def selected_types(self, hotel, selection):
        requested = selection['room_selections']
        types = {room.id: room for room in RoomType.objects.filter(hotel=hotel, id__in=[item['room_type_id'] for item in requested])}
        if len(types) != len(requested):
            raise BookingError('Có loại phòng không thuộc khách sạn đã chọn.', fields={'room_selections': 'Vui lòng chọn lại phòng.'})
        capacity = sum(types[item['room_type_id']].capacity * item['quantity'] for item in requested)
        guests = selection['guests']
        if capacity < guests['adults'] + guests['children']:
            raise BookingError('Số khách vượt sức chứa của các phòng đã chọn.', fields={'guests': 'Chọn thêm phòng hoặc giảm số khách.'})
        return types

    def calendar(self, hotel, start, end, *, exclude_hold_id=None, user_role='guest'):
        types = list(RoomType.objects.filter(hotel=hotel).order_by('id'))
        if not types:
            return {}
        days = list(dates_between(start, end))
        overrides = {(item.room_type_id, item.date): item for item in RoomAvailability.objects.filter(
            room_type__hotel=hotel, date__gte=start, date__lt=end)}
        occupied = defaultdict(int)
        new_bookings = defaultdict(int)

        bookings = BookingRoom.objects.select_related('booking').filter(
            booking__hotel=hotel, booking__check_in__lt=end.isoformat(), booking__check_out__gt=start.isoformat(),
        ).exclude(booking__status__in=[Booking.STATUS_CANCELLED, Booking.STATUS_NO_SHOW, Booking.STATUS_RELOCATED])
        for line in bookings:
            try:
                check_in = date.fromisoformat(line.booking.check_in)
                check_out = date.fromisoformat(line.booking.check_out)
            except ValueError:
                raise unavailable('Có đơn cũ chứa ngày không hợp lệ. Khách sạn cần kiểm tra trước khi nhận thêm đơn.') from None
            for day in dates_between(max(start, check_in), min(end, check_out)):
                if line.room_type_id:
                    occupied[line.room_type_id, day] += line.quantity
                    if line.booking.quote_id:
                        new_bookings[line.room_type_id, day] += line.quantity
                else:
                    # An old deleted room type cannot be assigned to a new type
                    # reliably. Reserve conservatively until operations resolve it.
                    for room in types:
                        occupied[room.id, day] += line.quantity

        legacy = Booking.objects.filter(hotel=hotel, rooms__isnull=True,
            check_in__lt=end.isoformat(), check_out__gt=start.isoformat()).exclude(status__in=[Booking.STATUS_CANCELLED, Booking.STATUS_NO_SHOW, Booking.STATUS_RELOCATED])
        for booking in legacy:
            try:
                check_in = date.fromisoformat(booking.check_in)
                check_out = date.fromisoformat(booking.check_out)
                quantity = max(1, int(booking.guests.get('rooms', 1)))
            except (ValueError, TypeError, AttributeError):
                raise unavailable('Có đơn cũ cần được khách sạn kiểm tra lại thông tin tồn phòng.') from None
            for day in dates_between(max(start, check_in), min(end, check_out)):
                for room in types:
                    occupied[room.id, day] += quantity

        held = defaultdict(int)
        holds = RoomHoldLine.objects.select_related('hold').filter(
            hold__hotel=hotel, hold__is_active=True, hold__expires_at__gt=timezone.now(),
            hold__check_in__lt=end.isoformat(), hold__check_out__gt=start.isoformat())
        if exclude_hold_id:
            holds = holds.exclude(hold__hold_id=exclude_hold_id)
        for line in holds:
            for day in dates_between(max(start, date.fromisoformat(line.hold.check_in)), min(end, date.fromisoformat(line.hold.check_out))):
                held[line.room_type_id, day] += line.quantity

        # Old checkout holds remain effective until their original TTL, but can
        # only be redeemed through the new authenticated quote flow.
        legacy_holds = RoomHold.objects.filter(hotel=hotel, quote__isnull=True, room_type__isnull=False,
            is_active=True, expires_at__gt=timezone.now(), check_in__lt=end.isoformat(), check_out__gt=start.isoformat())
        for hold in legacy_holds:
            for day in dates_between(max(start, date.fromisoformat(hold.check_in)), min(end, date.fromisoformat(hold.check_out))):
                held[hold.room_type_id, day] += hold.rooms

        result = {}
        for room in types:
            result[room.id] = []
            for day in days:
                override = overrides.get((room.id, day))
                used = occupied[room.id, day] + held[room.id, day]
                if override and override.total_rooms is None:
                    # Preserve the remaining stock recorded by the previous
                    # version: legacy bookings have already been deducted.
                    allocation = override.available_rooms + occupied[room.id, day] - new_bookings[room.id, day]
                    total = allocation
                    blocked = 0
                else:
                    total = override.total_rooms if override else room.total_rooms
                    blocked = override.blocked_rooms if override else 0
                    allocation = total - blocked
                result[room.id].append({
                    'date': day.isoformat(), 'total_rooms': total, 'blocked_rooms': blocked,
                    'occupied_rooms': used,
                    'available_rooms': max(0, allocation - used),
                    'nightly_rate': override.price if override else pricing_engine.calculate_price(room.base_price, day, total, occupied[room.id, day], user_role),
                    'is_available': allocation > used,
                })
        return result

    def ensure_available(self, hotel, selection, *, exclude_hold_id=None, user_role='guest'):
        self.selected_types(hotel, selection)
        start, end = stay_dates(selection['check_in'], selection['check_out'])
        calendar = self.calendar(hotel, start, end, exclude_hold_id=exclude_hold_id, user_role=user_role)
        for requested in selection['room_selections']:
            if any(day['available_rooms'] < requested['quantity'] for day in calendar[requested['room_type_id']]):
                raise unavailable()
        return calendar

    @transaction.atomic
    def update_day(self, hotel_id, payload):
        hotel = self.lock_hotel(hotel_id, approved=False)
        if not isinstance(payload, dict):
            raise BookingError('Thông tin tồn phòng không hợp lệ.')
        room_id = integer(payload.get('room_type_id'), 'room_type_id')
        room = RoomType.objects.filter(id=room_id, hotel=hotel).first()
        if room is None:
            raise BookingError('Không tìm thấy loại phòng.', status=404)
        try:
            day = date.fromisoformat(payload.get('date', ''))
        except (ValueError, TypeError):
            raise BookingError('Ngày cập nhật tồn phòng không hợp lệ.') from None
        today = timezone.localdate()
        if not today <= day <= today + timedelta(days=365):
            raise BookingError('Chỉ cập nhật tồn phòng trong 365 ngày tới.')
        total = integer(payload.get('total_rooms'), 'total_rooms', minimum=0, maximum=10000)
        blocked = integer(payload.get('blocked_rooms', 0), 'blocked_rooms', minimum=0, maximum=10000)
        rate = integer(payload.get('nightly_rate'), 'nightly_rate')
        occupied = self.calendar(hotel, day, day + timedelta(days=1))[room.id][0]['occupied_rooms']
        if blocked > total or total - blocked < occupied:
            raise unavailable('Lượng phòng mở bán không được thấp hơn số phòng đang giữ/đã đặt.')
        RoomAvailability.objects.update_or_create(room_type=room, date=day,
            defaults={'total_rooms': total, 'blocked_rooms': blocked, 'price': rate, 'available_rooms': total - blocked})
        return self.calendar(hotel, day, day + timedelta(days=1))[room.id][0]

    @transaction.atomic
    def update_prices(self, hotel_id, payload, *, owner_id):
        if not isinstance(payload, dict):
            raise BookingError('Nội dung yêu cầu phải là JSON object.')
        allowed = {'room_type_id', 'start_date', 'end_date', 'weekdays', 'nightly_rate',
                   'adjustment_percent', 'expected_base_price'}
        unknown = payload.keys() - allowed
        if unknown:
            raise BookingError('Chỉ cập nhật các trường giá phòng được phép.',
                fields={field: 'Không được cập nhật trường này.' for field in sorted(unknown)})
        room_id = integer(payload.get('room_type_id'), 'room_type_id', maximum=2 ** 63 - 1)
        rate = integer(payload.get('nightly_rate'), 'nightly_rate')

        def calendar_date(field):
            value = payload.get(field)
            try:
                parsed = date.fromisoformat(value)
                if parsed.isoformat() != value:
                    raise ValueError
                return parsed
            except (ValueError, TypeError):
                raise BookingError('Ngày cập nhật giá không hợp lệ.',
                    fields={field: 'Dùng định dạng YYYY-MM-DD.'}) from None

        start, end = calendar_date('start_date'), calendar_date('end_date')
        today = timezone.localdate(timezone=ZoneInfo('Asia/Ho_Chi_Minh'))
        if not today <= start <= today + timedelta(days=365):
            raise BookingError('Ngày bắt đầu phải trong 365 ngày tới.',
                fields={'start_date': 'Chọn từ hôm nay đến 365 ngày tới theo giờ Việt Nam.'})
        if end < start or end > today + timedelta(days=365):
            raise BookingError('Ngày kết thúc ngoài khoảng cho phép.',
                fields={'end_date': 'Chọn từ ngày bắt đầu đến 365 ngày tới theo giờ Việt Nam.'})
        if (end - start).days >= 90:
            raise BookingError('Mỗi lần cập nhật tối đa 90 ngày lịch.',
                fields={'end_date': 'Khoảng ngày gồm cả ngày bắt đầu và kết thúc, tối đa 90 ngày.'})
        weekdays = payload.get('weekdays')
        if (not isinstance(weekdays, list) or not 1 <= len(weekdays) <= 7
                or any(type(day) is not int or not 0 <= day <= 6 for day in weekdays)
                or len(set(weekdays)) != len(weekdays)):
            raise BookingError('Thứ trong tuần không hợp lệ.',
                fields={'weekdays': 'Chọn các thứ khác nhau, từ 0 (thứ Hai) đến 6 (Chủ nhật).'})
        days = [day for day in dates_between(start, end + timedelta(days=1)) if day.weekday() in weekdays]
        if not days:
            raise BookingError('Không có ngày nào khớp các thứ đã chọn.',
                fields={'weekdays': 'Chọn ít nhất một thứ xuất hiện trong khoảng ngày.'})

        hotel = self.lock_hotel(hotel_id, approved=False)
        if hotel.owner_id != owner_id:
            raise BookingError('Không tìm thấy khách sạn.', status=404)
        room = RoomType.objects.select_for_update().filter(pk=room_id, hotel=hotel).only(
            'id', 'total_rooms', 'base_price').first()
        if room is None:
            raise BookingError('Không tìm thấy loại phòng.', status=404)
        if 'adjustment_percent' in payload or 'expected_base_price' in payload:
            percent = integer(payload.get('adjustment_percent'), 'adjustment_percent', -99, 100)
            base = integer(payload.get('expected_base_price'), 'expected_base_price')
            if base != room.base_price:
                raise BookingError('Giá gốc đã thay đổi. Tải lại trang để xem giá mới trước khi áp dụng.',
                                   code='base_price_changed', status=409)
            # Round half up to whole VND. Always use the base so retries cannot compound.
            if rate != (base * (100 + percent) + 50) // 100:
                raise BookingError('Giá mỗi đêm không khớp với mức điều chỉnh.',
                                   fields={'adjustment_percent': 'Kiểm tra lại giá sau điều chỉnh.'})
        existing = {row.date: row for row in RoomAvailability.objects.filter(
            room_type=room, date__in=days).only('id', 'date', 'price')}
        changed, created = [], []
        for day in days:
            row = existing.get(day)
            if row is None:
                created.append(RoomAvailability(room_type=room, date=day, price=rate,
                    total_rooms=room.total_rooms, available_rooms=room.total_rooms, blocked_rooms=0))
            elif row.price != rate:
                row.price = rate
                changed.append(row)
        # Preserve every stock field, including NULL legacy allocations and
        # versions. Checkout derives occupancy independently under the same lock.
        if changed:
            RoomAvailability.objects.bulk_update(changed, ['price'], batch_size=90)
        if created:
            RoomAvailability.objects.bulk_create(created, batch_size=90)
        return {'room_type_id': room.id, 'nightly_rate': rate, 'updated_days': len(days),
                'updated_dates': [day.isoformat() for day in days]}
