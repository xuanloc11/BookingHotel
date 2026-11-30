import time

from django.core.management.base import BaseCommand
from django.utils import timezone

from app.models import RoomHold
from app.services.notification_service import deliver_pending


class Command(BaseCommand):
    help = 'Deliver persisted email notifications; --watch keeps a local worker running.'

    def add_arguments(self, parser):
        parser.add_argument('--limit', type=int, default=100)
        parser.add_argument('--watch', action='store_true')

    def handle(self, *args, **options):
        try:
            while True:
                RoomHold.objects.filter(is_active=True, expires_at__lte=timezone.now()).update(is_active=False)
                sent, failed = deliver_pending(limit=max(1, min(options['limit'], 1000)))
                if sent or failed or not options['watch']:
                    self.stdout.write(f'Notifications: {sent} delivered, {failed} retrying.')
                if not options['watch']:
                    break
                time.sleep(5)
        except KeyboardInterrupt:
            self.stdout.write('Notification worker stopped.')
