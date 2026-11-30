from datetime import timedelta
import logging

from django.conf import settings
from django.core.mail import send_mail
from django.db import connection, transaction
from django.db.models import Q
from django.template.loader import render_to_string
from django.utils import timezone
from django.utils.html import strip_tags

from app.models import NotificationOutbox

logger = logging.getLogger(__name__)
SUBJECTS = {'verification': 'Xác nhận tài khoản BookingHotel', 'password_reset': 'Đặt lại mật khẩu BookingHotel',
            'booking': 'Cập nhật đơn đặt phòng BookingHotel'}


def deliver_pending(limit=100):
    sent = failed = 0
    for _ in range(limit):
        with transaction.atomic():
            pending = NotificationOutbox.objects.filter(sent_at__isnull=True, available_at__lte=timezone.now(), attempts__lt=10).filter(
                Q(locked_until__isnull=True) | Q(locked_until__lte=timezone.now())).order_by('id')
            pending = pending.select_for_update(skip_locked=True) if connection.features.has_select_for_update_skip_locked else pending.select_for_update()
            item = pending.first()
            if item is None:
                break
            item.locked_until = timezone.now() + timedelta(minutes=5)
            item.attempts += 1
            item.save(update_fields=['locked_until', 'attempts'])
        try:
            html = render_to_string(f'emails/{item.template}.html', item.context)
            subject = SUBJECTS[item.template]
            if settings.EMAIL_DELIVERY_BACKEND == 'resend':
                import resend
                resend.api_key = settings.RESEND_API_KEY
                resend.Emails.send({'from': settings.RESEND_FROM_EMAIL, 'to': [item.recipient],
                                    'subject': subject, 'html': html}, {'idempotency_key': item.event_key})
            else:
                backend = ('django.core.mail.backends.console.EmailBackend' if settings.EMAIL_DELIVERY_BACKEND == 'console'
                           else 'django.core.mail.backends.locmem.EmailBackend')
                from django.core.mail import get_connection
                send_mail(subject, strip_tags(html), settings.RESEND_FROM_EMAIL, [item.recipient],
                          html_message=html, connection=get_connection(backend))
        except Exception as error:
            NotificationOutbox.objects.filter(pk=item.pk, sent_at__isnull=True).update(
                locked_until=None, available_at=timezone.now() + timedelta(seconds=min(3600, 30 * 2 ** item.attempts)),
                last_error=type(error).__name__)
            logger.warning('Notification %s failed (%s); scheduled for retry.', item.pk, type(error).__name__)
            failed += 1
        else:
            NotificationOutbox.objects.filter(pk=item.pk).update(sent_at=timezone.now(), locked_until=None, last_error='')
            sent += 1
    return sent, failed
