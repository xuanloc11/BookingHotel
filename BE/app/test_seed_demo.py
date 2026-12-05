from io import StringIO
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import TestCase, override_settings
from django.utils import timezone

from app.models import Booking, Hotel, RoomAvailability, RoomType


@override_settings(APP_ENV='test')
class DemoAudienceSeedTests(TestCase):
    def test_seeding_twice_preserves_one_completed_admin_stay_and_a_new_demo_customer(self):
        with patch.dict('os.environ', {'DEMO_PASSWORD': 'Local-demo-test-password-123!'}):
            call_command('seed_demo', stdout=StringIO())
            before = Booking.objects.values().get(booking_id='AUDIENCE-COMPLETED-FIXTURE')
            call_command('seed_demo', stdout=StringIO())
        self.assertEqual(Booking.objects.count(), 1)
        self.assertEqual(Booking.objects.values().get(booking_id='AUDIENCE-COMPLETED-FIXTURE'), before)
        self.assertEqual(Hotel.objects.count(), 1)
        self.assertEqual(RoomType.objects.count(), 2)
        self.assertEqual(get_user_model().objects.count(), 3)
        hotel = Hotel.objects.get(slug='demo-ha-noi')
        admin = get_user_model().objects.get(username='demo.admin@example.test')
        customer = get_user_model().objects.get(username='demo.customer@example.test')
        booking = Booking.objects.get(booking_id='AUDIENCE-COMPLETED-FIXTURE')
        self.assertEqual((booking.user_id, booking.hotel_id, booking.status), (admin.pk, hotel.pk, Booking.STATUS_COMPLETED))
        self.assertLess(booking.check_out, timezone.localdate().isoformat())
        self.assertEqual(booking.total, booking.price['total'])
        self.assertEqual(booking.price['subtotal'] + booking.price['taxes_and_fees'], booking.total)
        self.assertIsNone(booking.price['promotion'])
        self.assertFalse(booking.rooms.exists())
        self.assertFalse(RoomAvailability.objects.exists())
        self.assertFalse(Booking.objects.filter(user=customer, hotel=hotel, status=Booking.STATUS_COMPLETED).exists())
