from dataclasses import dataclass

from django.contrib.auth import authenticate, get_user_model
from django.contrib.auth.password_validation import validate_password
from django.contrib.auth.tokens import PasswordResetTokenGenerator, default_token_generator
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import IntegrityError, transaction
from django.utils.encoding import force_str
from django.utils.http import urlsafe_base64_decode

from app.models import AuthToken, Profile
from app.services.booking_validation import text
from app.services.email_service import EmailService
from app.services.errors import BookingError

User = get_user_model()


class EmailVerificationTokens(PasswordResetTokenGenerator):
    key_salt = 'bookinghotel.email-verification'

    def _make_hash_value(self, user, timestamp):
        profile = Profile.objects.get(user=user)
        return f'{super()._make_hash_value(user, timestamp)}:{profile.email_verified_at}:{profile.pending_email}'


verification_tokens = EmailVerificationTokens()


@dataclass
class AuthResult:
    user: User


def normalized_email(value):
    email = text(value, 'email', maximum=254).lower()
    try:
        validate_email(email)
    except ValidationError:
        raise BookingError('Địa chỉ email không hợp lệ.', fields={'email': 'Kiểm tra lại email.'}) from None
    return email


def valid_password(password, user):
    if not isinstance(password, str) or len(password) > 128:
        raise BookingError('Mật khẩu phải có từ 8 đến 128 ký tự.', fields={'password': 'Kiểm tra lại mật khẩu.'})
    try:
        validate_password(password, user)
    except ValidationError as error:
        raise BookingError('Mật khẩu chưa đủ mạnh.', fields={'password': ' '.join(error.messages)}) from None


class AuthService:
    @transaction.atomic
    def request_email_change(self, user, email):
        email = normalized_email(email)
        if email == user.email:
            return
        if User.objects.filter(username=email).exclude(pk=user.pk).exists():
            raise BookingError('Email này đã được sử dụng.', fields={'email': 'Chọn email khác.'})
        profile = Profile.objects.select_for_update().get(user=user)
        profile.pending_email = email
        profile.save(update_fields=['pending_email'])
        EmailService.send_verification_email(user, verification_tokens.make_token(user), recipient=email)

    @transaction.atomic
    def register(self, full_name, email, password, password_confirm):
        email = normalized_email(email)
        full_name = text(full_name, 'full_name', maximum=255)
        if password != password_confirm:
            raise BookingError('Xác nhận mật khẩu không khớp.', fields={'password_confirm': 'Nhập lại mật khẩu.'})
        candidate = User(username=email, email=email)
        valid_password(password, candidate)
        try:
            with transaction.atomic():
                user = User.objects.create_user(username=email, email=email, password=password, is_active=False)
        except IntegrityError:
            raise BookingError('Email này đã được đăng ký. Hãy đăng nhập hoặc đặt lại mật khẩu.', fields={'email': 'Email đã được sử dụng.'}) from None
        Profile.objects.create(user=user, full_name=full_name)
        EmailService.send_verification_email(user, verification_tokens.make_token(user))
        return AuthResult(user)

    def login(self, email, password):
        email = normalized_email(email)
        if not isinstance(password, str) or len(password) > 128:
            raise BookingError('Email hoặc mật khẩu không đúng.', status=401)
        user = authenticate(username=email, password=password)
        if user is None:
            raise BookingError('Email hoặc mật khẩu không đúng, hoặc tài khoản chưa được xác nhận.', code='invalid_credentials', status=401)
        Profile.objects.get_or_create(user=user, defaults={'full_name': user.get_full_name() or user.email})
        AuthToken.objects.filter(user=user).delete()
        return AuthResult(user)

    def reset_password(self, email):
        email = normalized_email(email)
        user = User.objects.filter(username=email, is_active=True).first()
        if user:
            EmailService.send_password_reset_email(user, default_token_generator.make_token(user))
        return 'Nếu email tồn tại, hướng dẫn đặt lại mật khẩu đã được gửi.'

    @transaction.atomic
    def confirm_reset_password(self, uidb64, token, new_password):
        try:
            uid = force_str(urlsafe_base64_decode(uidb64))
            user = User.objects.select_for_update().get(pk=uid, is_active=True)
        except (TypeError, ValueError, OverflowError, UnicodeDecodeError, User.DoesNotExist):
            return False
        if not isinstance(token, str) or not default_token_generator.check_token(user, token):
            return False
        valid_password(new_password, user)
        user.set_password(new_password)
        user.save(update_fields=['password'])
        # Django sessions include the password hash and are invalidated on the
        # next request; delete legacy bearer credentials at the same time.
        AuthToken.objects.filter(user=user).delete()
        return True

    def logout(self, user=None):
        if user and user.is_authenticated:
            AuthToken.objects.filter(user=user).delete()
