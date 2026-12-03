from collections import Counter
from datetime import timedelta

from django.utils import timezone

from app.models import Hotel
from app.repositories.hotel_repository import HotelRepository
from app.services.booking_validation import integer, stay_dates
from app.services.errors import BookingError
from app.services.inventory_service import InventoryService


class HotelService:
    def __init__(self, repository=None):
        self.repository = repository or HotelRepository()
        self.inventory = InventoryService()

    def list_hotels(self, limit=None, location=None, price_min=None, price_max=None, star_rating=None,
                    stars=None, amenities=None, sort_by=None, check_in=None, check_out=None, rooms_needed=1,
                    page=None, page_size=None):
        return self.search_hotels(limit=limit, location=location, price_min=price_min, price_max=price_max,
            star_rating=star_rating, stars=stars, amenities=amenities, sort_by=sort_by, check_in=check_in,
            check_out=check_out, rooms_needed=rooms_needed, page=page, page_size=page_size)['results']

    def search_hotels(self, limit=None, location=None, price_min=None, price_max=None, star_rating=None,
                      stars=None, amenities=None, sort_by=None, check_in=None, check_out=None, rooms_needed=1,
                      page=None, page_size=None):
        if limit is not None:
            integer(limit, 'limit', maximum=100)
        if page is not None:
            integer(page, 'page', maximum=10_000)
        if page_size is not None:
            integer(page_size, 'page_size', maximum=100)
        if price_min is not None:
            integer(price_min, 'price_min', minimum=0)
        if price_max is not None:
            integer(price_max, 'price_max', minimum=0)
        if price_min is not None and price_max is not None and price_min > price_max:
            raise BookingError('Khoảng giá không hợp lệ.', fields={'price_max': 'Giá tối đa phải lớn hơn hoặc bằng giá tối thiểu.'})
        if stars is not None and not 1 <= stars <= 5:
            raise BookingError('Bộ lọc số sao không hợp lệ.', fields={'stars': 'Chọn từ 1 đến 5 sao.'})
        if star_rating is not None and not 0 <= star_rating <= 5:
            raise BookingError('Bộ lọc đánh giá không hợp lệ.', fields={'star_rating': 'Chọn mức đánh giá từ 0 đến 5.'})
        integer(rooms_needed, 'rooms', maximum=6)
        if bool(check_in) != bool(check_out):
            raise BookingError('Vui lòng chọn cả ngày nhận và trả phòng.')
        stay = stay_dates(check_in, check_out) if check_in and check_out else None
        requested_pagination = page is not None or page_size is not None
        should_limit = requested_pagination or limit is not None
        effective_page = (page or 1) if should_limit else None
        effective_page_size = (page_size or limit or 12) if requested_pagination else limit
        database_page = effective_page if should_limit and stay is None else None
        database_page_size = effective_page_size if database_page is not None else None

        hotels, database_total, all_amenities, database_page = self.repository.search(
            location=location, price_min=price_min, price_max=price_max, star_rating=star_rating,
            stars=stars, amenities=amenities, sort_by=sort_by, page=database_page,
            page_size=database_page_size)
        if stay is None and should_limit:
            effective_page = database_page
        if stay:
            start, end = stay
            available = []
            for hotel_data in hotels:
                hotel = Hotel.objects.get(pk=hotel_data['id'])
                calendar = self.inventory.calendar(hotel, start, end)
                rooms = sum(min(day['available_rooms'] for day in days) for days in calendar.values())
                if rooms >= rooms_needed:
                    hotel_data['available_rooms'] = rooms
                    available.append(hotel_data)
            hotels = available
            total = len(hotels)
            total_pages = (total + effective_page_size - 1) // effective_page_size if should_limit else 0
            if should_limit:
                effective_page = min(effective_page, total_pages) if total_pages else 1
                start_index = (effective_page - 1) * effective_page_size
                hotels = hotels[start_index:start_index + effective_page_size]
            results = hotels
        else:
            total = database_total
            total_pages = (total + effective_page_size - 1) // effective_page_size if should_limit else 0
            results = hotels

        if requested_pagination:
            pagination = {
                'page': effective_page,
                'page_size': effective_page_size,
                'total': total,
                'total_pages': total_pages,
            }
        else:
            pagination = None
        return {'results': results, 'amenities': all_amenities, 'pagination': pagination}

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
