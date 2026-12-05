from dataclasses import dataclass
from copy import deepcopy
from datetime import datetime, time, timedelta
from decimal import Decimal, ROUND_HALF_UP
from hashlib import sha256
import json
import re
from secrets import compare_digest
from uuid import uuid4

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Avg, Count, F
from django.utils import timezone

from app.models import Booking, BookingQuote, BookingRoom, BookingStatusHistory, Hotel, Profile, Promotion, Review, RoomAvailability, RoomHold, RoomHoldLine
from app.services import booking_validation as validation
from app.services.email_service import EmailService
from app.services.errors import BookingError
from app.services.inventory_service import InventoryService
from app.services.promotion_service import promotion_hold_counts, require_promotion_audience, require_promotion_capacity


@dataclass
class BookingCreationResult:
    booking: Booking
    payload: dict
    created: bool = True


class BookingService:
    def __init__(self):
        self.inventory = InventoryService()

    def _require_user(self, user):
        if not user or not user.is_authenticated or not user.is_active:
            raise BookingError('Vui lòng đăng nhập để đặt phòng.', code='authentication_required', status=401)

    def _lock_user(self, user):
        self._require_user(user)
        self._require_user(get_user_model().objects.select_for_update().get(pk=user.pk))

    def _quote(self, quote_id, user):
        quote_id = validation.text(quote_id, 'quote_id', maximum=32)
        quote = BookingQuote.objects.filter(quote_id=quote_id, user=user).first()
        if quote is None:
            raise BookingError('Không tìm thấy báo giá.', code='quote_not_found', status=404)
        return quote

    def _active_quote(self, quote):
        if quote.expires_at <= timezone.now():
            raise BookingError('Báo giá đã hết hạn. Vui lòng kiểm tra và giữ phòng lại.', code='quote_expired', status=409)
        validation.stay_dates(quote.selection['check_in'], quote.selection['check_out'])

    def quote_payload(self, quote):
        return {'quote_id': quote.quote_id, 'expires_at': quote.expires_at.isoformat(), 'selection': quote.selection,
                'price': quote.price, 'room_lines': quote.room_lines, 'payment_methods': ['pay_at_hotel']}

    def create_quote(self, payload, user):
        self._require_user(user)
        selection = validation.selection(payload)
        hotel = Hotel.objects.filter(pk=selection['hotel_id'], status=Hotel.STATUS_APPROVED).first()
        if hotel is None:
            raise BookingError('Không tìm thấy khách sạn đang mở bán.', status=404)
        types = self.inventory.selected_types(hotel, selection)
        calendar = self.inventory.ensure_available(hotel, selection, user_role='member')
        lines, nightly_totals = [], {}
        for requested in selection['room_selections']:
            room = types[requested['room_type_id']]
            quantity = requested['quantity']
            rates = [{'date': day['date'], 'unit_price': day['nightly_rate'], 'total': day['nightly_rate'] * quantity}
                     for day in calendar[room.id]]
            if any(rate['unit_price'] <= 0 for rate in rates):
                raise BookingError('Khách sạn chưa thiết lập giá hợp lệ cho thời gian này.', code='rate_unavailable', status=409)
            for rate in rates:
                nightly_totals[rate['date']] = nightly_totals.get(rate['date'], 0) + rate['total']
            lines.append({'room_type_id': room.id, 'room_type_name': room.name, 'quantity': quantity,
                          'price': rates[0]['unit_price'], 'subtotal': sum(rate['total'] for rate in rates), 'nightly_rates': rates})
        subtotal = sum(line['subtotal'] for line in lines)
        tax_rate = Decimal(settings.BOOKING_TAX_RATE)
        if not Decimal('0') <= tax_rate <= Decimal('1'):
            raise BookingError('Cấu hình giá chưa hợp lệ.', status=503)
        taxes = int((Decimal(subtotal) * tax_rate).quantize(Decimal('1'), rounding=ROUND_HALF_UP))
        start = datetime.strptime(selection['check_in'], '%Y-%m-%d').date()
        deadline = timezone.make_aware(datetime.combine(start - timedelta(days=hotel.cancellation_free_days), time.min))
        policy = hotel.cancellation_policy or (
            f'Hủy miễn phí trước {deadline.strftime("%d/%m/%Y %H:%M")} (giờ Việt Nam).'
            if hotel.is_refundable else 'Phòng không áp dụng hoàn tiền khi hủy theo chính sách khách sạn.')
        price = {'currency': 'VND', 'nightly_rate': next(iter(nightly_totals.values())),
                 'nights': len(nightly_totals), 'rooms': selection['guests']['rooms'], 'subtotal': subtotal,
                 'discount_amount': 0, 'discounted_subtotal': subtotal, 'promotion': None,
                 'tax_rate': str(tax_rate), 'taxes_and_fees': taxes, 'total': subtotal + taxes,
                 'nightly_totals': [{'date': day, 'total': amount} for day, amount in nightly_totals.items()],
                 'cancellation_policy': policy, 'cancellation_deadline': deadline.isoformat(), 'is_refundable': hotel.is_refundable,
                 'deposit_percentage': hotel.deposit_percentage, 'room_lines': lines}
        quote = BookingQuote.objects.create(quote_id=uuid4().hex, user=user, hotel=hotel, selection=selection,
            price=price, room_lines=lines, expires_at=timezone.now() + timedelta(minutes=settings.ROOM_HOLD_MINUTES))
        return self.quote_payload(quote)

    @transaction.atomic
    def create_room_hold(self, payload, user=None):
        self._lock_user(user)
        quote = self._quote(payload.get('quote_id', ''), user)
        hotel = self.inventory.lock_hotel(quote.hotel_id)
        self._active_quote(quote)
        if Booking.objects.filter(quote=quote).exists():
            raise BookingError('Báo giá này đã được dùng để đặt phòng.', code='quote_consumed', status=409)
        hold = RoomHold.objects.filter(quote=quote, user=user).first()
        if hold and hold.is_active and hold.expires_at > timezone.now():
            return {'hold_id': hold.hold_id, **self.quote_payload(quote)}
        snapshot = quote.price.get('promotion')
        if snapshot:
            promotion_id = snapshot.get('id') if isinstance(snapshot, dict) else None
            promotion = (Promotion.objects.filter(pk=promotion_id, hotel=hotel).first()
                         if type(promotion_id) is int else None)
            if promotion is None:
                message = 'Mã khuyến mãi trong báo giá không còn tồn tại. Vui lòng lấy báo giá mới.'
                raise BookingError(message, code='promotion_invalid', fields={'promotion_code': message})
            # Re-holding a released quote is a new claim. An existing active claim can transfer.
            already_claimed = promotion_hold_counts(hotel.pk, user_id=user.pk).get(promotion.pk, 0) > 0
            require_promotion_capacity(promotion, user_id=user.pk, already_claimed=already_claimed)
        RoomHold.objects.filter(user=user, hotel=hotel, is_active=True).update(is_active=False)
        self.inventory.ensure_available(hotel, quote.selection)
        hold, _ = RoomHold.objects.update_or_create(quote=quote, defaults={
            'hold_id': uuid4().hex, 'user': user, 'hotel': hotel, 'session_id': '', 'room_type': None,
            'check_in': quote.selection['check_in'], 'check_out': quote.selection['check_out'],
            'rooms': quote.selection['guests']['rooms'], 'expires_at': quote.expires_at, 'is_active': True})
        hold.lines.all().delete()
        RoomHoldLine.objects.bulk_create([RoomHoldLine(hold=hold, room_type_id=room['room_type_id'], quantity=room['quantity'])
            for room in quote.selection['room_selections']])
        return {'hold_id': hold.hold_id, **self.quote_payload(quote)}

    def _locked_active_hold(self, hold_id, user):
        hold_id = validation.text(hold_id, 'hold_id', maximum=50)
        existing = RoomHold.objects.filter(hold_id=hold_id, user=user).only('hotel_id').first()
        if existing is None:
            raise BookingError('Không tìm thấy lượt giữ phòng.', code='hold_not_found', status=404)
        self.inventory.lock_hotel(existing.hotel_id)
        # Re-read after the hotel lock: releases, bookings and promotion changes use this lock.
        hold = RoomHold.objects.select_related('quote').get(pk=existing.pk, user=user)
        if not hold.is_active or hold.expires_at <= timezone.now() or hold.quote is None:
            raise BookingError('Lượt giữ phòng đã hết hạn hoặc không còn hiệu lực.', code='hold_expired', status=409)
        self._active_quote(hold.quote)
        if Booking.objects.filter(quote=hold.quote).exists():
            raise BookingError('Báo giá này đã được dùng để đặt phòng.', code='quote_consumed', status=409)
        return hold

    def _hold_payload(self, hold):
        return {'hold_id': hold.hold_id, **self.quote_payload(hold.quote),
                'expires_at': hold.expires_at.isoformat()}

    @transaction.atomic
    def get_room_hold(self, hold_id, user):
        self._lock_user(user)
        return self._hold_payload(self._locked_active_hold(hold_id, user))

    @transaction.atomic
    def apply_hold_promotion(self, hold_id, payload, user):
        self._lock_user(user)
        hold = self._locked_active_hold(hold_id, user)
        expected_quote_id = validation.text(payload.get('quote_id'), 'quote_id', maximum=32)
        if hold.quote.quote_id != expected_quote_id:
            raise BookingError('Báo giá đã thay đổi. Vui lòng tải lại giá trước khi tiếp tục.',
                               code='quote_changed', status=409)
        code = payload.get('promotion_code')
        invalid_promotion = BookingError('Mã khuyến mãi không hợp lệ hoặc đã hết thời gian áp dụng.',
            code='promotion_invalid', fields={'promotion_code': 'Kiểm tra mã và thời gian áp dụng của khách sạn.'})
        if not isinstance(code, str):
            raise invalid_promotion
        code = code.strip()
        if len(code) > 50 or (code and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', code)):
            raise invalid_promotion
        promotion = None
        if code:
            today = timezone.localdate()
            try:
                promotion = Promotion.objects.get(hotel_id=hold.hotel_id, code__iexact=code.upper(),
                    is_active=True, start_date__lte=today, end_date__gte=today)
            except (Promotion.DoesNotExist, Promotion.MultipleObjectsReturned):
                raise invalid_promotion from None
            if (promotion.discount_type not in {Promotion.TYPE_PERCENTAGE, Promotion.TYPE_FIXED}
                    or not isinstance(promotion.discount_value, int) or promotion.discount_value <= 0
                    or (promotion.discount_type == Promotion.TYPE_PERCENTAGE and promotion.discount_value > 100)):
                raise invalid_promotion

        # Reprice from the original room subtotal, never from an already discounted total.
        price = deepcopy(hold.quote.price)
        subtotal = price['subtotal']
        discount = 0
        if promotion:
            require_promotion_audience(promotion, user_id=user.pk)
            start, end = validation.stay_dates(hold.quote.selection['check_in'], hold.quote.selection['check_out'])
            requirements = []
            if promotion.stay_start_date is not None and start < promotion.stay_start_date:
                requirements.append(f'nhận phòng từ {promotion.stay_start_date.strftime("%d/%m/%Y")}')
            if promotion.stay_end_date is not None and end > promotion.stay_end_date:
                requirements.append(f'trả phòng chậm nhất {promotion.stay_end_date.strftime("%d/%m/%Y")}')
            # Stay length is calendar nights, not nights multiplied by room quantity.
            if (end - start).days < promotion.min_nights:
                requirements.append(f'lưu trú ít nhất {promotion.min_nights} đêm')
            if subtotal < promotion.min_subtotal:
                amount = f'{promotion.min_subtotal:,}'.replace(',', '.')
                requirements.append(f'tiền phòng trước giảm giá và thuế ít nhất {amount} ₫')
            if requirements:
                message = 'Mã này yêu cầu ' + ' và '.join(requirements) + '.'
                raise BookingError(message, code='promotion_not_eligible', fields={'promotion_code': message})
            current_promotion = price.get('promotion') or {}
            already_claimed = (isinstance(current_promotion, dict)
                and hold.quote.hotel_id == hold.hotel_id
                and type(current_promotion.get('id')) is int and current_promotion['id'] == promotion.pk)
            require_promotion_capacity(promotion, user_id=user.pk,
                already_claimed=already_claimed, exclude_hold_id=hold.hold_id)
            discount = (int((Decimal(subtotal) * Decimal(promotion.discount_value) / 100)
                            .quantize(Decimal('1'), rounding=ROUND_HALF_UP))
                        if promotion.discount_type == Promotion.TYPE_PERCENTAGE else promotion.discount_value)
        discount = min(subtotal, discount)
        discounted_subtotal = subtotal - discount
        taxes = int((Decimal(discounted_subtotal) * Decimal(price['tax_rate']))
                    .quantize(Decimal('1'), rounding=ROUND_HALF_UP))
        price.update(discount_amount=discount, discounted_subtotal=discounted_subtotal,
                     taxes_and_fees=taxes, total=discounted_subtotal + taxes,
                     promotion=({'id': promotion.id, 'code': promotion.code, 'name': promotion.name,
                                 'discount_type': promotion.discount_type, 'discount_value': promotion.discount_value}
                                if promotion else None))
        quote = BookingQuote.objects.create(quote_id=uuid4().hex, user=user, hotel_id=hold.hotel_id,
            selection=hold.quote.selection, room_lines=hold.quote.room_lines, price=price,
            expires_at=hold.quote.expires_at)
        hold.quote = quote
        hold.save(update_fields=['quote'])
        return self._hold_payload(hold)

    @transaction.atomic
    def release_hold(self, hold_id, user):
        self._require_user(user)
        hold = RoomHold.objects.filter(hold_id=hold_id, user=user).first()
        if hold is None:
            raise BookingError('Không tìm thấy lượt giữ phòng.', status=404)
        self.inventory.lock_hotel(hold.hotel_id, approved=False)
        RoomHold.objects.filter(pk=hold.pk, is_active=True).update(is_active=False)

    @transaction.atomic
    def create_booking(self, payload, user=None):
        self._lock_user(user)
        key = validation.text(payload.get('idempotency_key', ''), 'idempotency_key', maximum=128)
        quote_id = validation.text(payload.get('quote_id', ''), 'quote_id', maximum=32)
        hold_id = validation.text(payload.get('hold_id', ''), 'hold_id', maximum=50)
        customer = validation.customer(payload.get('customer'))
        payment = validation.payment(payload.get('payment'))
        fingerprint = sha256(json.dumps({'quote_id': quote_id, 'hold_id': hold_id, 'customer': customer, 'payment': payment},
                                        sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        existing = Booking.objects.filter(user=user, idempotency_key=key).first()
        if existing:
            if existing.request_fingerprint != fingerprint:
                raise BookingError('Yêu cầu thử lại có thông tin khác với lần trước.', code='idempotency_conflict', status=409)
            return BookingCreationResult(existing, self._booking_payload(existing), created=False)
        quote = self._quote(quote_id, user)
        hotel = self.inventory.lock_hotel(quote.hotel_id)
        self._active_quote(quote)
        if Booking.objects.filter(quote=quote).exists():
            raise BookingError('Báo giá này đã được dùng để đặt phòng.', code='quote_consumed', status=409)
        hold = RoomHold.objects.filter(hold_id=hold_id, quote=quote, user=user, is_active=True, expires_at__gt=timezone.now()).first()
        if hold is None:
            raise BookingError('Lượt giữ phòng đã hết hạn hoặc không còn hiệu lực.', code='hold_expired', status=409)
        self.inventory.ensure_available(hotel, quote.selection, exclude_hold_id=hold.hold_id)
        booking = Booking.objects.create(user=user, quote=quote, idempotency_key=key, request_fingerprint=fingerprint,
            booking_id=f'BK-{uuid4().hex[:16].upper()}', hotel=hotel, hotel_name=hotel.name, hotel_thumbnail=hotel.thumbnail,
            check_in=quote.selection['check_in'], check_out=quote.selection['check_out'], guests=quote.selection['guests'],
            customer=customer, payment=payment, status=Booking.STATUS_PENDING, currency='VND', total=quote.price['total'], price=quote.price,
            deposit_amount=int(Decimal(quote.price['total']) * Decimal(quote.price['deposit_percentage']) / 100),
            cancellation_deadline=datetime.fromisoformat(quote.price['cancellation_deadline']), is_refundable=quote.price['is_refundable'],
            is_group_booking=quote.selection['guests']['rooms'] >= 10)
        BookingRoom.objects.bulk_create([BookingRoom(booking=booking, room_type_id=line['room_type_id'],
            room_type_name=line['room_type_name'], quantity=line['quantity'], price=line['price']) for line in quote.room_lines])
        promotion = quote.price.get('promotion')
        if promotion:
            # Count accepted booking requests once; cancellation does not undo historical usage.
            Promotion.objects.filter(pk=promotion['id'], hotel=hotel).update(usage_count=F('usage_count') + 1)
        hold.is_active = False
        hold.save(update_fields=['is_active'])
        history = BookingStatusHistory.objects.create(booking=booking, actor=user, to_status=Booking.STATUS_PENDING)
        EmailService.queue_booking_notification(booking, history)
        return BookingCreationResult(booking, self._booking_payload(booking))

    def _booking_payload(self, booking):
        return {**booking.to_summary(), 'customer_email': booking.customer.get('email', ''),
                'confirmation_message': 'Đã nhận yêu cầu đặt phòng. Vui lòng chờ khách sạn xác nhận.'}

    def list_user_bookings(self, user):
        return [booking.to_summary() for booking in Booking.objects.filter(user=user).prefetch_related('rooms', 'review').order_by('-created_at')]

    def get_booking(self, booking_id, user):
        booking = Booking.objects.filter(booking_id=booking_id, user=user).prefetch_related('rooms', 'review').first()
        return booking.to_summary() if booking else None

    def get_guest_booking(self, booking_id, contact):
        booking = Booking.objects.filter(booking_id=booking_id, user__isnull=True).prefetch_related('rooms', 'review').first()
        if booking and (compare_digest(contact.lower().encode(), booking.customer.get('email', '').lower().encode())
                        or compare_digest(contact.encode(), booking.customer.get('phone', '').encode())):
            return booking.to_summary()
        return None

    @transaction.atomic
    def create_review(self, booking_id, payload, user):
        self._require_user(user)
        rating = validation.integer(payload.get('rating'), 'rating', maximum=5)
        content = validation.text(payload.get('content', ''), 'content', maximum=2000)
        booking = Booking.objects.filter(booking_id=booking_id, user=user).first()
        if booking is None or booking.hotel_id is None:
            raise BookingError('Không tìm thấy đơn đặt phòng.', status=404)
        hotel = Hotel.objects.select_for_update().filter(pk=booking.hotel_id).first()
        if hotel is None:
            raise BookingError('Không tìm thấy khách sạn.', status=404)
        booking = Booking.objects.select_for_update().get(pk=booking.pk)
        if booking.status != Booking.STATUS_COMPLETED:
            raise BookingError('Chỉ có thể đánh giá sau khi hoàn tất lưu trú.', code='review_not_allowed', status=409)
        if Review.objects.filter(booking=booking).exists():
            raise BookingError('Đơn đặt phòng này đã được đánh giá.', code='review_exists', status=409)

        profile_name = Profile.objects.filter(user=user).values_list('full_name', flat=True).first()
        review = Review.objects.create(
            hotel=hotel,
            booking=booking,
            customer_name=profile_name or booking.customer.get('first_name', '') or user.email,
            rating=rating,
            content=content,
        )
        aggregate = Review.objects.filter(hotel=hotel).aggregate(average=Avg('rating'), total=Count('id'))
        hotel.rating = round(float(aggregate['average'] or 0), 2)
        hotel.reviews_count = aggregate['total'] or 0
        hotel.save(update_fields=['rating', 'reviews_count', 'updated_at'])
        return {
            'id': review.id,
            'rating': review.rating,
            'content': review.content,
            'reply': review.reply,
            'status': review.status,
            'created_at': review.created_at.isoformat(),
        }

    def cancel_booking(self, booking_id, user):
        return self.transition(booking_id, user, Booking.STATUS_CANCELLED, customer_action=True)

    @transaction.atomic
    def transition(self, booking_id, actor, new_status, *, reason='', customer_action=False):
        self._require_user(actor)
        booking = Booking.objects.filter(booking_id=booking_id).first()
        if booking is None or booking.hotel_id is None:
            raise BookingError('Không tìm thấy đơn đặt phòng.', status=404)
        hotel = self.inventory.lock_hotel(booking.hotel_id, approved=False)
        booking = Booking.objects.select_for_update().get(pk=booking.pk)
        if customer_action:
            if booking.user_id != actor.id:
                raise BookingError('Không tìm thấy đơn đặt phòng.', status=404)
            if new_status != Booking.STATUS_CANCELLED:
                raise BookingError('Thao tác không hợp lệ.', status=403)
            check_in = timezone.make_aware(datetime.combine(datetime.strptime(booking.check_in, '%Y-%m-%d').date(), time.min))
            if timezone.now() >= check_in:
                raise BookingError('Đã qua thời hạn hủy trực tuyến. Vui lòng liên hệ khách sạn.', code='cancellation_closed', status=409)
        else:
            is_admin = actor.is_superuser or Profile.objects.filter(user=actor, role=Profile.ROLE_ADMIN).exists()
            if hotel.owner_id != actor.id and not is_admin:
                raise BookingError('Không tìm thấy đơn đặt phòng.', status=404)
        if new_status == booking.status:
            return booking.to_summary()
        transitions = {Booking.STATUS_PENDING: {Booking.STATUS_CONFIRMED, Booking.STATUS_CANCELLED},
            Booking.STATUS_CONFIRMED: {Booking.STATUS_COMPLETED, Booking.STATUS_CANCELLED, Booking.STATUS_NO_SHOW, Booking.STATUS_RELOCATED}}
        if not isinstance(new_status, str) or new_status not in transitions.get(booking.status, set()):
            raise BookingError('Không thể chuyển đơn sang trạng thái này.', code='invalid_status_transition', status=409)
        if new_status == Booking.STATUS_COMPLETED and booking.check_out > timezone.localdate().isoformat():
            raise BookingError('Chỉ hoàn tất đơn từ ngày trả phòng.', code='stay_not_completed', status=409)
        if new_status == Booking.STATUS_NO_SHOW and booking.check_in > timezone.localdate().isoformat():
            raise BookingError('Chỉ đánh dấu không đến từ ngày nhận phòng.', status=409)
        reason = validation.text(reason, 'reason', maximum=500, required=False)
        previous = booking.status
        if booking.quote_id is None and new_status in {Booking.STATUS_CANCELLED, Booking.STATUS_NO_SHOW, Booking.STATUS_RELOCATED}:
            # The previous release stored remaining inventory directly. Restore
            # only those legacy rows; gross-allocation rows derive reservations.
            for line in booking.rooms.exclude(room_type_id=None):
                RoomAvailability.objects.filter(room_type_id=line.room_type_id, total_rooms__isnull=True,
                    date__gte=booking.check_in, date__lt=booking.check_out).update(available_rooms=F('available_rooms') + line.quantity)
        booking.status = new_status
        if new_status == Booking.STATUS_CANCELLED:
            booking.cancellation_fee = (booking.total if not booking.is_refundable else booking.deposit_amount
                if booking.cancellation_deadline and timezone.now() > booking.cancellation_deadline else 0)
        booking.save(update_fields=['status', 'cancellation_fee', 'updated_at'])
        history = BookingStatusHistory.objects.create(booking=booking, actor=actor, from_status=previous, to_status=new_status, reason=reason)
        EmailService.queue_booking_notification(booking, history)
        return booking.to_summary()
