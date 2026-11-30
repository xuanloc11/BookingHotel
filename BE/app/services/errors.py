class BookingError(ValueError):
    def __init__(self, message, *, code='invalid_request', status=400, fields=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.fields = fields or {}


def unavailable(message='Không còn đủ phòng cho thời gian bạn chọn.'):
    return BookingError(message, code='rooms_unavailable', status=409)
