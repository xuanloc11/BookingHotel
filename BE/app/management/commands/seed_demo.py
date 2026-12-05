from datetime import timedelta
import os

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.utils import timezone

from app.models import Booking, Hotel, Profile, RoomType


class Command(BaseCommand):
    help = 'Create local demo accounts, one hotel and a completed admin stay. Disabled in staging/production.'

    @transaction.atomic
    def handle(self, *args, **options):
        if settings.APP_ENV not in {'development', 'test'}:
            raise CommandError('Demo seeding is only available in development/test.')
        password = os.environ.get('DEMO_PASSWORD', '')
        if len(password) < 12:
            raise CommandError('Set DEMO_PASSWORD to at least 12 characters for local demo accounts.')
        users = {}
        for role in ['customer', 'vendor', 'admin']:
            email = f'demo.{role}@example.test'
            user, _ = get_user_model().objects.get_or_create(username=email, defaults={'email': email})
            user.is_active = True
            user.is_staff = user.is_superuser = role == 'admin'
            user.set_password(password)
            user.save()
            Profile.objects.update_or_create(user=user, defaults={'full_name': f'Demo {role}', 'role': role, 'email_verified_at': timezone.now()})
            users[role] = user
            self.stdout.write(email)
        hotel, _ = Hotel.objects.get_or_create(slug='demo-ha-noi', defaults={
            'owner': users['vendor'], 'name': 'Khách sạn Demo Hà Nội', 'address': 'Hoàn Kiếm, Hà Nội',
            'province': 'Hà Nội', 'status': Hotel.STATUS_APPROVED, 'price_per_night': 800000,
            'thumbnail': '/assets/images/thumbs/room-details-thumb1.jpg', 'description': 'Khách sạn mẫu dành cho kiểm thử và phát triển.',
            'amenities': ['Wi-Fi miễn phí', 'Điều hòa'], 'stars': 3})
        RoomType.objects.get_or_create(hotel=hotel, name='Standard Demo', defaults={
            'base_price': 800000, 'capacity': 2, 'total_rooms': 3, 'features': ['Wi-Fi miễn phí', 'Điều hòa']})
        RoomType.objects.get_or_create(hotel=hotel, name='Family Demo', defaults={
            'base_price': 1200000, 'capacity': 4, 'total_rooms': 2, 'features': ['Wi-Fi miễn phí', 'Phòng gia đình']})
        # Keep the customer new; the admin account demonstrates returning-guest promotions.
        check_in = timezone.localdate() - timedelta(days=7)
        check_out = check_in + timedelta(days=2)
        price = {'currency': 'VND', 'nightly_rate': 800000, 'nights': 2, 'rooms': 1, 'subtotal': 1600000,
                 'discount_amount': 0, 'discounted_subtotal': 1600000, 'promotion': None,
                 'tax_rate': '0.10', 'taxes_and_fees': 160000, 'total': 1760000,
                 'nightly_totals': [{'date': (check_in + timedelta(days=offset)).isoformat(), 'total': 800000}
                                    for offset in range(2)],
                 'cancellation_policy': 'Đơn mẫu đã hoàn tất tại khách sạn.',
                 'cancellation_deadline': (timezone.now() - timedelta(days=8)).isoformat(),
                 'is_refundable': True, 'deposit_percentage': 0, 'room_lines': []}
        Booking.objects.get_or_create(booking_id='AUDIENCE-COMPLETED-FIXTURE', defaults={
            'user': users['admin'], 'hotel': hotel, 'hotel_name': hotel.name, 'hotel_thumbnail': hotel.thumbnail,
            'check_in': check_in.isoformat(), 'check_out': check_out.isoformat(),
            'guests': {'adults': 2, 'children': 0, 'rooms': 1},
            'customer': {'first_name': 'Demo', 'last_name': 'Admin', 'email': users['admin'].email,
                         'phone': '0901234567', 'country': 'Việt Nam', 'special_requests': ''},
            'payment': {'method': 'pay_at_hotel', 'provider': 'manual'},
            'status': Booking.STATUS_COMPLETED, 'currency': 'VND', 'total': price['total'], 'price': price})
        self.stdout.write(self.style.SUCCESS('Demo ready: /hotel/demo-ha-noi/'))
