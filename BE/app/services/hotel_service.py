from collections import Counter
from datetime import timedelta

from django.utils import timezone

from app.models import Hotel
from app.repositories.hotel_repository import HotelRepository
from app.services.booking_validation import integer, stay_dates
from app.services.errors import BookingError
from app.services.hotel_filters import AndExpression, AmenitiesExpression, LocationExpression, PriceRangeExpression, StarRatingExpression, ReviewScoreExpression
from app.services.inventory_service import InventoryService


class HotelService:
    def __init__(self, repository=None):
        self.repository = repository or HotelRepository()
        self.inventory = InventoryService()

    def list_hotels(self, limit=None, location=None, price_min=None, price_max=None, star_rating=None,
                    stars=None, amenities=None, sort_by=None, check_in=None, check_out=None, rooms_needed=1):
        if limit is not None:
            integer(limit, 'limit', maximum=100)
        integer(rooms_needed, 'rooms', maximum=6)
        if bool(check_in) != bool(check_out):
            raise BookingError('Vui lòng chọn cả ngày nhận và trả phòng.')
        hotels = self._apply_filters(self.repository.list_all(), location, price_min, price_max, star_rating, stars, amenities)
        if check_in and check_out:
            start, end = stay_dates(check_in, check_out)
            available = []
            for hotel_data in hotels:
                hotel = Hotel.objects.get(pk=hotel_data['id'])
                calendar = self.inventory.calendar(hotel, start, end)
                rooms = sum(min(day['available_rooms'] for day in days) for days in calendar.values())
                if rooms >= rooms_needed:
                    hotel_data['available_rooms'] = rooms
                    available.append(hotel_data)
            hotels = available
        if sort_by in {'price_asc', 'price_desc'}:
            hotels.sort(key=lambda hotel: hotel.get('price_per_night', 0), reverse=sort_by == 'price_desc')
        else:
            hotels.sort(key=lambda hotel: (hotel.get('rating', 0), hotel.get('reviews_count', 0)), reverse=True)
        return hotels[:limit] if limit is not None else hotels

    def get_hotel_by_id(self, hotel_id):
        return self.repository.get_by_id(hotel_id)

    def get_hotel_by_identifier(self, identifier):
        return self.repository.get_by_slug_or_id(identifier)

    def get_hotel_details(self, identifier):
        hotel = self.get_hotel_by_identifier(identifier)
        return {**hotel, 'images': [hotel['thumbnail']] if hotel['thumbnail'] else []} if hotel else None

    def get_hotel_availability(self, identifier, room_type_id=None, start_date=None, end_date=None, user_role='guest'):
        hotel_data = self.get_hotel_by_identifier(identifier)
        if not hotel_data:
            return []
        hotel = Hotel.objects.get(pk=hotel_data['id'])
        start = start_date or timezone.localdate()
        end = end_date or start + timedelta(days=90)
        if not 1 <= (end - start).days <= 90:
            raise BookingError('Khoảng lịch phòng phải từ 1 đến 90 ngày.')
        calendar = self.inventory.calendar(hotel, start, end, user_role=user_role)
        if room_type_id:
            return calendar.get(room_type_id, [])
        if not calendar:
            return []
        result = []
        for index in range((end - start).days):
            days = [items[index] for items in calendar.values()]
            remaining = sum(day['available_rooms'] for day in days)
            result.append({'date': days[0]['date'], 'available_rooms': remaining, 'is_available': remaining > 0,
                           'nightly_rate': min(day['nightly_rate'] for day in days)})
        return result

    def list_provinces(self):
        counts = Counter(hotel.get('province', 'Unknown') for hotel in self.repository.list_all())
        return [{'name': name, 'hotel_count': count} for name, count in sorted(counts.items())]

    def _apply_filters(self, hotels, location=None, price_min=None, price_max=None, star_rating=None, stars=None, amenities=None):
        expression = AndExpression(LocationExpression(location), PriceRangeExpression(price_min, price_max),
            ReviewScoreExpression(star_rating), StarRatingExpression(stars), AmenitiesExpression(amenities))
        return [hotel for hotel in hotels if expression.interpret(hotel)]
