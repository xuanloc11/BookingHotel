from app.models import Hotel


def _normalize_search_text(value: str) -> str:
    import unicodedata

    return unicodedata.normalize('NFC', value).casefold()


class HotelRepository:
    def _hotel_to_dict(self, hotel: Hotel, include_rooms: bool = False) -> dict:
        data = {
            'id': hotel.id,
            'slug': hotel.slug,
            'name': hotel.name,
            'province': hotel.province,
            'address': hotel.address,
            'price_per_night': hotel.price_per_night,
            'stars': hotel.stars,
            'rating': hotel.rating,
            'reviews_count': hotel.reviews_count,
            'amenities': hotel.amenities,
            'thumbnail': hotel.thumbnail,
            'description': hotel.description,
            'status': hotel.status,
        }
        if include_rooms:
            data['room_types'] = [
                {
                    'id': r.id,
                    'name': r.name,
                    'price': r.base_price,
                    'capacity': r.capacity,
                    'available_rooms': r.total_rooms,
                    'features': r.features,
                }
                for r in hotel.room_types.all()
            ]
        return data

    def list_all(self) -> list[dict]:
        hotels = Hotel.objects.filter(status=Hotel.STATUS_APPROVED)
        return [self._hotel_to_dict(hotel) for hotel in hotels]

    def search(self, *, location=None, price_min=None, price_max=None, star_rating=None, stars=None,
               amenities=None, sort_by=None, page=None, page_size=None) -> tuple[list[dict], int, list[str], int | None]:
        hotels = Hotel.objects.filter(status=Hotel.STATUS_APPROVED)
        requested_amenities = [str(amenity).strip() for amenity in amenities or [] if str(amenity).strip()]
        location_query = location.strip() if location and location.strip() else None
        if price_min is not None:
            hotels = hotels.filter(price_per_night__gte=price_min)
        if price_max is not None:
            hotels = hotels.filter(price_per_night__lte=price_max)
        if star_rating is not None:
            hotels = hotels.filter(rating__gte=star_rating)
        if stars is not None:
            hotels = hotels.filter(stars__gte=stars)
        if location_query or requested_amenities:
            # Keep case folding and canonical Unicode matching identical across database backends.
            hotels = list(hotels)
            if location_query:
                needle = _normalize_search_text(location_query)
                hotels = [hotel for hotel in hotels if needle in
                          _normalize_search_text(f'{hotel.province or ""} {hotel.address or ""}')]
            if requested_amenities:
                needles = [_normalize_search_text(amenity) for amenity in requested_amenities]
                hotels = [hotel for hotel in hotels if all(
                    any(needle in _normalize_search_text(str(amenity)) for amenity in hotel.amenities or [])
                    for needle in needles
                )]

            if sort_by == 'price_asc':
                hotels.sort(key=lambda hotel: (hotel.price_per_night, hotel.pk))
            elif sort_by == 'price_desc':
                hotels.sort(key=lambda hotel: (-hotel.price_per_night, hotel.pk))
            else:
                hotels.sort(key=lambda hotel: (-hotel.rating, -hotel.reviews_count, hotel.pk))
            total = len(hotels)
        else:
            if sort_by == 'price_asc':
                hotels = hotels.order_by('price_per_night', 'pk')
            elif sort_by == 'price_desc':
                hotels = hotels.order_by('-price_per_night', 'pk')
            else:
                hotels = hotels.order_by('-rating', '-reviews_count', 'pk')
            total = hotels.count()

        all_amenities = sorted({str(amenity).strip() for row in Hotel.objects.filter(
            status=Hotel.STATUS_APPROVED).values_list('amenities', flat=True)
                                for amenity in row or [] if str(amenity).strip()}, key=str.casefold)
        if page is not None and page_size is not None:
            total_pages = (total + page_size - 1) // page_size
            page = min(page, total_pages) if total_pages else 1
            offset = (page - 1) * page_size
            hotels = hotels[offset:offset + page_size]
        return [self._hotel_to_dict(hotel) for hotel in hotels], total, all_amenities, page

    def get_by_id(self, hotel_id: int) -> dict | None:
        try:
            hotel = Hotel.objects.get(id=hotel_id, status=Hotel.STATUS_APPROVED)
            return self._hotel_to_dict(hotel, include_rooms=True)
        except Hotel.DoesNotExist:
            return None

    def get_by_slug_or_id(self, identifier: str | int) -> dict | None:
        try:
            hotel = Hotel.objects.get(slug=identifier, status=Hotel.STATUS_APPROVED)
            return self._hotel_to_dict(hotel, include_rooms=True)
        except Hotel.DoesNotExist:
            try:
                if isinstance(identifier, str) and identifier.isdigit() or isinstance(identifier, int):
                    hotel = Hotel.objects.get(id=int(identifier), status=Hotel.STATUS_APPROVED)
                    return self._hotel_to_dict(hotel, include_rooms=True)
            except Hotel.DoesNotExist:
                pass
            return None
