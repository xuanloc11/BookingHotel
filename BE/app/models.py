from django.conf import settings
from django.db import models


class Profile(models.Model):
	ROLE_CUSTOMER = 'customer'
	ROLE_VENDOR = 'vendor'
	ROLE_ADMIN = 'admin'
	ROLE_CHOICES = [
		(ROLE_CUSTOMER, 'Customer'),
		(ROLE_VENDOR, 'Vendor'),
		(ROLE_ADMIN, 'Admin'),
	]

	user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='profile')
	full_name = models.CharField(max_length=255)
	phone = models.CharField(max_length=30, blank=True, default='')
	avatar_url = models.URLField(blank=True, default='')
	role = models.CharField(max_length=20, choices=ROLE_CHOICES, default=ROLE_CUSTOMER)
	email_verified_at = models.DateTimeField(null=True, blank=True)
	pending_email = models.EmailField(blank=True, default='')

	def __str__(self) -> str:
		return self.full_name or self.user.email


class Hotel(models.Model):
	STATUS_PENDING = 'pending'
	STATUS_APPROVED = 'approved'
	STATUS_REJECTED = 'rejected'
	STATUS_CHOICES = [(STATUS_PENDING, 'Pending'), (STATUS_APPROVED, 'Approved'), (STATUS_REJECTED, 'Rejected')]

	owner = models.OneToOneField(
		settings.AUTH_USER_MODEL,
		on_delete=models.CASCADE,
		related_name='owned_hotel',
		null=True,
		blank=True
	)
	name = models.CharField(max_length=255)
	slug = models.SlugField(max_length=255, unique=True, null=True, blank=True)
	province = models.CharField(max_length=255, default='')
	address = models.CharField(max_length=255)
	price_per_night = models.PositiveIntegerField(default=0)
	stars = models.PositiveIntegerField(default=5)
	rating = models.FloatField(default=0.0)
	reviews_count = models.PositiveIntegerField(default=0)
	amenities = models.JSONField(default=list)
	thumbnail = models.URLField(blank=True, default='')
	description = models.TextField(blank=True, default='')
	status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_PENDING)
	deposit_percentage = models.PositiveIntegerField(default=0)
	cancellation_free_days = models.PositiveIntegerField(default=0)
	is_refundable = models.BooleanField(default=True)
	cancellation_policy = models.TextField(blank=True, default='')
	created_at = models.DateTimeField(auto_now_add=True)
	updated_at = models.DateTimeField(auto_now=True)

	def __str__(self) -> str:
		return self.name

class RoomType(models.Model):
	hotel = models.ForeignKey(Hotel, on_delete=models.CASCADE, related_name='room_types')
	name = models.CharField(max_length=255)
	base_price = models.PositiveIntegerField(default=0)
	capacity = models.PositiveIntegerField(default=2)
	total_rooms = models.PositiveIntegerField(default=1)
	features = models.JSONField(default=list)
	created_at = models.DateTimeField(auto_now_add=True)
	updated_at = models.DateTimeField(auto_now=True)

	def __str__(self) -> str:
		return f"{self.hotel.name} - {self.name}"

class RoomAvailability(models.Model):
	room_type = models.ForeignKey(RoomType, on_delete=models.CASCADE, related_name='availabilities')
	date = models.DateField()
	price = models.PositiveIntegerField()
	available_rooms = models.PositiveIntegerField()
	version = models.IntegerField(default=0)
	# Null preserves legacy rows whose available_rooms was already decremented.
	# New overrides specify the gross allocation; reservations are derived once.
	total_rooms = models.PositiveIntegerField(null=True, blank=True)
	blocked_rooms = models.PositiveIntegerField(default=0)

	class Meta:
		unique_together = ('room_type', 'date')
		constraints = [models.CheckConstraint(
			condition=models.Q(total_rooms__isnull=True) | models.Q(blocked_rooms__lte=models.F('total_rooms')),
			name='availability_blocked_within_total')]

	def __str__(self) -> str:
		return f"{self.room_type.name} - {self.date} - {self.available_rooms} rooms"

class AuthToken(models.Model):
	user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='auth_token')
	access_token = models.CharField(max_length=255, unique=True)
	refresh_token = models.CharField(max_length=255, unique=True)
	created_at = models.DateTimeField(auto_now_add=True)
	last_used_at = models.DateTimeField(auto_now=True)

	def touch(self) -> None:
		self.save(update_fields=['last_used_at'])


class Booking(models.Model):
	STATUS_PENDING = 'pending'
	STATUS_CONFIRMED = 'confirmed'
	STATUS_CANCELLED = 'cancelled'
	STATUS_COMPLETED = 'completed'
	STATUS_NO_SHOW = 'no_show'
	STATUS_RELOCATED = 'relocated'

	STATUS_CHOICES = [
		(STATUS_PENDING, 'Pending'),
		(STATUS_CONFIRMED, 'Confirmed'),
		(STATUS_CANCELLED, 'Cancelled'),
		(STATUS_COMPLETED, 'Completed'),
		(STATUS_NO_SHOW, 'No Show'),
		(STATUS_RELOCATED, 'Relocated'),
	]

	user = models.ForeignKey(
		settings.AUTH_USER_MODEL,
		null=True,
		blank=True,
		on_delete=models.SET_NULL,
		related_name='bookings',
	)
	booking_id = models.CharField(max_length=32, unique=True)
	hotel = models.ForeignKey(
		'Hotel',
		on_delete=models.SET_NULL,
		null=True,
		blank=True,
		related_name='bookings'
	)
	hotel_name = models.CharField(max_length=255)
	hotel_thumbnail = models.URLField(blank=True, default='')
	check_in = models.CharField(max_length=10)
	check_out = models.CharField(max_length=10)
	guests = models.JSONField(default=dict)
	customer = models.JSONField(default=dict)
	payment = models.JSONField(default=dict)
	status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_PENDING)
	currency = models.CharField(max_length=8, default='VND')
	total = models.BigIntegerField(default=0)
	price = models.JSONField(default=dict)
	deposit_amount = models.BigIntegerField(default=0)
	is_deposit_paid = models.BooleanField(default=False)
	cancellation_deadline = models.DateTimeField(null=True, blank=True)
	cancellation_fee = models.BigIntegerField(default=0)
	is_refundable = models.BooleanField(default=True)
	is_group_booking = models.BooleanField(default=False)
	quote = models.OneToOneField('BookingQuote', null=True, blank=True, on_delete=models.SET_NULL, related_name='booking')
	idempotency_key = models.CharField(max_length=128, null=True, blank=True)
	request_fingerprint = models.CharField(max_length=64, blank=True, default='')
	created_at = models.DateTimeField(auto_now_add=True)
	updated_at = models.DateTimeField(auto_now=True)

	class Meta:
		constraints = [models.UniqueConstraint(fields=['user', 'idempotency_key'], name='booking_user_idempotency_unique')]
		indexes = [models.Index(fields=['hotel', 'check_in', 'check_out'], name='booking_hotel_dates_idx')]

	def to_summary(self) -> dict:
		review = getattr(self, 'review', None)
		return {
			'id': self.id,
			'booking_id': self.booking_id,
			'hotel_id': self.hotel_id,
			'hotel_name': self.hotel_name,
			'hotel_thumbnail': self.hotel_thumbnail or None,
			'check_in': self.check_in,
			'check_out': self.check_out,
			'guests': self.guests,
			'customer': self.customer,
			'status': self.status,
			'total': self.total,
			'currency': self.currency,
			'deposit_amount': self.deposit_amount,
			'is_deposit_paid': self.is_deposit_paid,
			'cancellation_deadline': self.cancellation_deadline.isoformat() if self.cancellation_deadline else None,
			'cancellation_fee': self.cancellation_fee,
			'is_refundable': self.is_refundable,
			'is_group_booking': self.is_group_booking,
			'price': self.price,
			'review': {
				'id': review.id,
				'rating': review.rating,
				'content': review.content,
				'reply': review.reply,
				'status': review.status,
				'created_at': review.created_at.isoformat(),
			} if review else None,
			'created_at': self.created_at.isoformat(),
			'rooms': [room.to_dict() for room in self.rooms.all()],
		}

class PaymentInstallment(models.Model):
	STATUS_UNPAID = 'unpaid'
	STATUS_PAID = 'paid'
	STATUS_CHOICES = [(STATUS_UNPAID, 'Unpaid'), (STATUS_PAID, 'Paid')]

	booking = models.ForeignKey(Booking, on_delete=models.CASCADE, related_name='installments')
	installment_name = models.CharField(max_length=255)
	amount = models.BigIntegerField()
	due_date = models.DateField()
	status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_UNPAID)
	created_at = models.DateTimeField(auto_now_add=True)
	updated_at = models.DateTimeField(auto_now=True)

	def __str__(self) -> str:
		return f"{self.installment_name} - {self.booking.booking_id} - {self.status}"

class BookingRoom(models.Model):
	booking = models.ForeignKey(Booking, on_delete=models.CASCADE, related_name='rooms')
	room_type = models.ForeignKey('RoomType', on_delete=models.SET_NULL, null=True, blank=True)
	room_type_name = models.CharField(max_length=255)
	quantity = models.PositiveIntegerField(default=1)
	price = models.PositiveIntegerField(default=0)

	def to_dict(self):
		return {
			'room_type_id': self.room_type_id,
			'room_type_name': self.room_type_name,
			'quantity': self.quantity,
			'price': self.price,
		}

class Review(models.Model):
	STATUS_PENDING = 'pending'
	STATUS_REPLIED = 'replied'
	STATUS_CHOICES = [(STATUS_PENDING, 'Pending'), (STATUS_REPLIED, 'Replied')]

	hotel = models.ForeignKey(Hotel, on_delete=models.CASCADE, related_name='reviews')
	booking = models.OneToOneField(Booking, on_delete=models.SET_NULL, null=True, blank=True, related_name='review')
	customer_name = models.CharField(max_length=255)
	rating = models.PositiveSmallIntegerField(default=5)
	content = models.TextField()
	reply = models.TextField(blank=True, default='')
	status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_PENDING)
	created_at = models.DateTimeField(auto_now_add=True)

	def __str__(self):
		return f"{self.customer_name} - {self.hotel.name} - {self.rating} stars"


class Promotion(models.Model):
	TYPE_PERCENTAGE = 'percentage'
	TYPE_FIXED = 'fixed'
	TYPE_CHOICES = [(TYPE_PERCENTAGE, 'Percentage'), (TYPE_FIXED, 'Fixed Amount')]
	GUEST_ALL = 'all'
	GUEST_NEW = 'new_guests'
	GUEST_RETURNING = 'returning_guests'
	GUEST_SCOPE_CHOICES = [(GUEST_ALL, 'All guests'), (GUEST_NEW, 'New guests'), (GUEST_RETURNING, 'Returning guests')]

	hotel = models.ForeignKey(Hotel, on_delete=models.CASCADE, related_name='promotions')
	code = models.CharField(max_length=50)
	name = models.CharField(max_length=255)
	discount_type = models.CharField(max_length=20, choices=TYPE_CHOICES, default=TYPE_PERCENTAGE)
	discount_value = models.PositiveIntegerField(default=0)
	min_nights = models.PositiveIntegerField(default=1)
	min_subtotal = models.PositiveIntegerField(default=0)
	stay_start_date = models.DateField(null=True, blank=True, default=None)
	stay_end_date = models.DateField(null=True, blank=True, default=None)
	start_date = models.DateField()
	end_date = models.DateField()
	usage_count = models.PositiveIntegerField(default=0)
	usage_limit = models.PositiveIntegerField(null=True, blank=True, default=None)
	per_user_limit = models.PositiveIntegerField(null=True, blank=True, default=None)
	guest_scope = models.CharField(max_length=20, choices=GUEST_SCOPE_CHOICES, default=GUEST_ALL)
	is_active = models.BooleanField(default=True)
	created_at = models.DateTimeField(auto_now_add=True)

	class Meta:
		constraints = [
			models.UniqueConstraint(fields=('hotel', 'code'), name='uniq_promotion_hotel_code'),
			models.CheckConstraint(condition=models.Q(min_nights__gte=1, min_nights__lte=30),
				name='promotion_min_nights_range'),
			models.CheckConstraint(condition=models.Q(min_subtotal__gte=0, min_subtotal__lte=1_000_000_000),
				name='promotion_min_subtotal_range'),
			models.CheckConstraint(condition=(models.Q(stay_start_date__isnull=True)
				| models.Q(stay_end_date__isnull=True) | models.Q(stay_end_date__gt=models.F('stay_start_date'))),
				name='promotion_stay_dates_order'),
			models.CheckConstraint(condition=(models.Q(usage_limit__isnull=True)
				| models.Q(usage_limit__gte=1, usage_limit__lte=1_000_000)), name='promotion_usage_limit_range'),
			models.CheckConstraint(condition=(models.Q(per_user_limit__isnull=True)
				| models.Q(per_user_limit__gte=1, per_user_limit__lte=1_000_000)), name='promotion_per_user_limit_range'),
			models.CheckConstraint(condition=models.Q(guest_scope__in=['all', 'new_guests', 'returning_guests']),
				name='promotion_guest_scope_valid'),
		]

	def __str__(self):
		return f"{self.code} - {self.hotel.name}"


class Transaction(models.Model):
	STATUS_PENDING = 'pending'
	STATUS_COMPLETED = 'completed'
	STATUS_CHOICES = [(STATUS_PENDING, 'Pending'), (STATUS_COMPLETED, 'Completed')]

	TYPE_PAYOUT = 'payout'
	TYPE_REVENUE = 'revenue'
	TYPE_CHOICES = [(TYPE_PAYOUT, 'Payout'), (TYPE_REVENUE, 'Revenue')]

	hotel = models.ForeignKey(Hotel, on_delete=models.CASCADE, related_name='transactions')
	transaction_id = models.CharField(max_length=50, unique=True)
	type = models.CharField(max_length=20, choices=TYPE_CHOICES, default=TYPE_REVENUE)
	amount = models.BigIntegerField(default=0)
	commission_fee = models.BigIntegerField(default=0)
	net_amount = models.BigIntegerField(default=0)
	description = models.CharField(max_length=255)
	status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_COMPLETED)
	created_at = models.DateTimeField(auto_now_add=True)

	def __str__(self):
		return f"{self.transaction_id} - {self.hotel.name} - {self.amount}"


class VendorSetting(models.Model):
	user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='vendor_setting')
	company_name = models.CharField(max_length=255, blank=True, default='')
	tax_id = models.CharField(max_length=50, blank=True, default='')
	bank_name = models.CharField(max_length=255, blank=True, default='')
	bank_branch = models.CharField(max_length=255, blank=True, default='')
	account_name = models.CharField(max_length=255, blank=True, default='')
	account_number = models.CharField(max_length=50, blank=True, default='')

	def __str__(self):
		return f"{self.user.email} - Settings"

class RoomHold(models.Model):
	hold_id = models.CharField(max_length=50, unique=True)
	hotel = models.ForeignKey(Hotel, on_delete=models.CASCADE, related_name='holds')
	room_type = models.ForeignKey(RoomType, on_delete=models.CASCADE, related_name='holds', null=True, blank=True)
	session_id = models.CharField(max_length=255)
	check_in = models.CharField(max_length=10)
	check_out = models.CharField(max_length=10)
	rooms = models.PositiveIntegerField(default=1)
	expires_at = models.DateTimeField()
	created_at = models.DateTimeField(auto_now_add=True)
	is_active = models.BooleanField(default=True)
	user = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.CASCADE, related_name='room_holds')
	quote = models.OneToOneField('BookingQuote', null=True, blank=True, on_delete=models.CASCADE, related_name='hold')

	class Meta:
		indexes = [models.Index(fields=['hotel', 'is_active', 'expires_at'], name='hold_active_expiry_idx')]

	def __str__(self):
		return f"Hold {self.hold_id} - {self.hotel.name}"


class NewsletterSubscription(models.Model):
	email = models.EmailField(unique=True)
	is_active = models.BooleanField(default=True)
	created_at = models.DateTimeField(auto_now_add=True)

	def __str__(self):
		return self.email


class WithdrawalRequest(models.Model):
	STATUS_PENDING = 'pending'
	STATUS_APPROVED = 'approved'
	STATUS_REJECTED = 'rejected'
	STATUS_CHOICES = [
		(STATUS_PENDING, 'Pending'),
		(STATUS_APPROVED, 'Approved'),
		(STATUS_REJECTED, 'Rejected')
	]

	vendor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='withdrawals')
	amount = models.BigIntegerField()
	status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_PENDING)
	bank_name = models.CharField(max_length=255)
	account_number = models.CharField(max_length=50)
	account_name = models.CharField(max_length=255)
	created_at = models.DateTimeField(auto_now_add=True)
	processed_at = models.DateTimeField(null=True, blank=True)

	def __str__(self):
		return f"Withdrawal {self.id} - {self.vendor.email} - {self.amount}"


class BookingQuote(models.Model):
	quote_id = models.CharField(max_length=32, unique=True)
	user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='booking_quotes')
	hotel = models.ForeignKey(Hotel, on_delete=models.CASCADE, related_name='quotes')
	selection = models.JSONField()
	price = models.JSONField()
	room_lines = models.JSONField()
	expires_at = models.DateTimeField()
	created_at = models.DateTimeField(auto_now_add=True)


class RoomHoldLine(models.Model):
	hold = models.ForeignKey(RoomHold, on_delete=models.CASCADE, related_name='lines')
	room_type = models.ForeignKey(RoomType, on_delete=models.PROTECT, related_name='hold_lines')
	quantity = models.PositiveIntegerField()

	class Meta:
		constraints = [
			models.UniqueConstraint(fields=['hold', 'room_type'], name='hold_room_type_unique'),
			models.CheckConstraint(condition=models.Q(quantity__gt=0), name='hold_quantity_positive'),
		]


class BookingStatusHistory(models.Model):
	booking = models.ForeignKey(Booking, on_delete=models.CASCADE, related_name='status_history')
	actor = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
	from_status = models.CharField(max_length=20, blank=True, default='')
	to_status = models.CharField(max_length=20)
	reason = models.CharField(max_length=500, blank=True, default='')
	created_at = models.DateTimeField(auto_now_add=True)


class NotificationOutbox(models.Model):
	event_key = models.CharField(max_length=160, unique=True)
	recipient = models.EmailField()
	template = models.CharField(max_length=32)
	context = models.JSONField()
	attempts = models.PositiveIntegerField(default=0)
	available_at = models.DateTimeField()
	locked_until = models.DateTimeField(null=True, blank=True)
	sent_at = models.DateTimeField(null=True, blank=True)
	last_error = models.CharField(max_length=255, blank=True, default='')
	created_at = models.DateTimeField(auto_now_add=True)

	class Meta:
		indexes = [models.Index(fields=['sent_at', 'available_at'], name='outbox_pending_idx')]


class AuthRateLimit(models.Model):
	key = models.CharField(max_length=64, unique=True)
	window_started_at = models.DateTimeField()
	attempts = models.PositiveIntegerField(default=0)
