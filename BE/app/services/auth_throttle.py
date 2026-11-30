from datetime import timedelta
from hashlib import sha256

from django.db import transaction
from django.utils import timezone

from app.models import AuthRateLimit
from app.services.errors import BookingError


def check_auth_rate(request, scope, identifier='', *, limit=20, seconds=600):
    # REMOTE_ADDR is supplied by the trusted reverse proxy, never by an arbitrary
    # X-Forwarded-For header. A separate account bucket covers shared proxies.
    identities = [(f'ip:{request.META.get("REMOTE_ADDR", "unknown")}', limit)]
    if isinstance(identifier, str) and identifier:
        identities.append((f'account:{identifier.strip().lower()[:254]}', max(5, limit // 2)))
    limited = False
    for identity, maximum in identities:
        key = sha256(f'{scope}:{identity}'.encode()).hexdigest()
        with transaction.atomic():
            row, _ = AuthRateLimit.objects.select_for_update().get_or_create(key=key, defaults={'window_started_at': timezone.now()})
            if row.window_started_at <= timezone.now() - timedelta(seconds=seconds):
                row.window_started_at = timezone.now()
                row.attempts = 0
            row.attempts += 1
            row.save(update_fields=['window_started_at', 'attempts'])
            limited = limited or row.attempts > maximum
    if limited:
        raise BookingError('Bạn đã thử quá nhiều lần. Vui lòng đợi 10 phút rồi thử lại.', code='rate_limited', status=429)
