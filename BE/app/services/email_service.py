from hashlib import sha256

from django.conf import settings
from django.utils import timezone
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode

from app.models import NotificationOutbox


class EmailService:
    @staticmethod
    def _queue(template, recipient, context, event_key):
        NotificationOutbox.objects.get_or_create(event_key=event_key, defaults={
            'recipient': recipient, 'template': template, 'context': context, 'available_at': timezone.now()})
        return True

    @staticmethod
    def send_verification_email(user, token, recipient=None):
        uid = urlsafe_base64_encode(force_bytes(user.pk))
        return EmailService._queue('verification', recipient or user.email,
            {'link': f'{settings.FRONTEND_URL.rstrip("/")}/verify-email?uid={uid}&token={token}'},
            f'verification:{user.pk}:{sha256(token.encode()).hexdigest()[:24]}')

    @staticmethod
    def send_password_reset_email(user, token):
        uid = urlsafe_base64_encode(force_bytes(user.pk))
        return EmailService._queue('password_reset', user.email,
            {'link': f'{settings.FRONTEND_URL.rstrip("/")}/reset-password?uid={uid}&token={token}'},
            f'password-reset:{user.pk}:{sha256(token.encode()).hexdigest()[:24]}')

    @staticmethod
    def queue_booking_notification(booking, history):
        labels = {'pending': 'Đã nhận yêu cầu, đang chờ khách sạn xác nhận', 'confirmed': 'Khách sạn đã xác nhận',
                  'cancelled': 'Đã hủy', 'completed': 'Đã hoàn tất lưu trú',
                  'no_show': 'Khách không đến nhận phòng', 'relocated': 'Đơn được chuyển chỗ nghỉ, vui lòng liên hệ hỗ trợ'}
        return EmailService._queue('booking', booking.customer['email'], {
            'booking_id': booking.booking_id, 'hotel_name': booking.hotel_name,
            'check_in': booking.check_in, 'check_out': booking.check_out,
            'status_label': labels[booking.status], 'total': booking.total,
            'policy': booking.price.get('cancellation_policy', ''),
            'link': f'{settings.FRONTEND_URL.rstrip("/")}/booking-success?bookingId={booking.booking_id}'},
            f'booking:{booking.booking_id}:history:{history.pk}')

    @staticmethod
    def send_booking_confirmation(payload):
        # Compatibility for the previous observer; delivery still goes through
        # the durable outbox and does not call the provider inside a transaction.
        return EmailService._queue('booking', payload['customer_email'], {
            **payload, 'status_label': 'Đã nhận yêu cầu đặt phòng', 'total': payload.get('price', {}).get('total', 0),
            'link': f'{settings.FRONTEND_URL.rstrip("/")}/find-booking'}, f'booking:{payload["booking_id"]}:legacy')
