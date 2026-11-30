import os

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.utils import timezone

from app.models import Hotel, Profile, RoomType


class Command(BaseCommand):
    help = 'Create local demo accounts and one hotel. Disabled in staging/production.'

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
        self.stdout.write(self.style.SUCCESS('Demo ready: /hotel/demo-ha-noi/'))
