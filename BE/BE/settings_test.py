"""Isolated test databases. Set TEST_DATABASE_URL for PostgreSQL concurrency tests."""
import os

from .settings import *  # noqa: F403
from .settings import _database_from_url

DEBUG = False
ALLOWED_HOSTS = ['testserver', 'localhost', '127.0.0.1']
PASSWORD_HASHERS = ['django.contrib.auth.hashers.MD5PasswordHasher']
EMAIL_DELIVERY_BACKEND = 'locmem'
EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
SECURE_SSL_REDIRECT = False
SESSION_COOKIE_SECURE = False
CSRF_COOKIE_SECURE = False

test_url = os.environ.get('TEST_DATABASE_URL')
if test_url:
    DATABASES = {'default': _database_from_url(test_url)}
    DATABASES['default']['TEST'] = {'NAME': 'test_bookinghotel'}
else:
    DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': ':memory:'}}
