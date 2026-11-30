# Kế hoạch đưa BookingHotel vào vận hành thực tế

Ngày đánh giá: 30/11/2026. Căn cứ: mã nguồn hiện tại và kiểm tra cục bộ; chưa kiểm thử toàn bộ luồng trên một hệ thống đang chạy.

> Bản đánh giá ban đầu được lập trước khi đồng bộ 17 commit mới từ remote. Các phát hiện bên dưới là ghi nhận tại thời điểm đó. Trạng thái code sau triển khai, phần tương thích và phạm vi còn lại được cập nhật trong [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md).

## 1. Mục tiêu và phạm vi đề xuất

Đưa BookingHotel thành nền tảng đặt phòng cho khách hàng, chủ khách sạn và đội vận hành, với ba yêu cầu cốt lõi: tồn phòng chính xác, giá thống nhất và mọi thay đổi đơn/tiền đều truy vết được.

Giả định để lập lịch:

- Thị trường ban đầu tại Việt Nam; tiếng Việt và thanh toán bằng VND.
- Chạy thử với 5–10 khách sạn ở một địa phương; mỗi tài khoản đối tác quản lý một khách sạn như mô hình hiện tại.
- Nhóm có 2 lập trình viên làm toàn thời gian, QA bán thời gian và một người phụ trách khách sạn/hỗ trợ khách hàng. Thời gian dưới đây là ước lượng với nguồn lực này.
- Khách đăng nhập và xác nhận email trước khi đặt phòng ở phiên bản đầu.
- Khách sạn dành một lượng phòng cụ thể cho nền tảng và cập nhật thay đổi từ lễ tân/kênh bán khác. Đây là điều kiện vận hành trong thời gian chưa tích hợp PMS/channel manager.

Hai mốc phát hành:

| Mốc | Thời gian dự kiến | Phạm vi dùng thật |
| --- | --- | --- |
| Chạy thử có kiểm soát | 6–8 tuần | Tìm phòng, báo giá, giữ phòng, đặt/hủy, khách sạn xác nhận, thanh toán tại khách sạn, đội hỗ trợ xử lý sự cố |
| Vận hành thương mại giới hạn | 12–14 tuần | Bổ sung một cổng thanh toán, hoàn tiền, đối soát, hoa hồng và chi trả đối tác có chứng từ |

Lịch tích hợp thanh toán phụ thuộc việc mở tài khoản nhà cung cấp và hoàn tất hợp tác với khách sạn. Khởi động các việc này từ tuần đầu; chỉ mở tính năng khi đạt tiêu chí nghiệm thu.

## 2. Hiện trạng có bằng chứng trong code

Đã có Next.js/React, Django, các model khách sạn/loại phòng/đặt phòng, ba nhóm người dùng, giao diện extranet/admin, giữ phòng, email, khuyến mãi và yêu cầu rút tiền. Có thể tiếp tục phát triển trên nền này.

Các phần sau cần xử lý trước khi mở rộng người dùng:

| Mức | Phát hiện | Bằng chứng | Tác động và hướng xử lý |
| --- | --- | --- | --- |
| P0 | Tồn phòng vẫn có công thức giả lập theo ngày | [hotel_service.py](../BE/app/services/hotel_service.py#L43), [lịch phòng](../BE/app/services/hotel_service.py#L202) | Tìm kiếm/lịch phòng có thể khác lượng phòng thực tế. Thay bằng tồn theo loại phòng và từng ngày. |
| P0 | Tạo đơn và giữ phòng chưa kiểm tra, khóa tồn kho | [booking_service.py](../BE/app/services/booking_service.py#L53), [create_room_hold](../BE/app/services/booking_service.py#L166) | `transaction.atomic` hiện tại chưa ngăn hai yêu cầu cùng lấy phòng cuối. Cần kiểm tra và cập nhật tồn trong cùng giao dịch có khóa. |
| P0 | Giữ phòng chỉ lưu tổng phòng cấp khách sạn | [RoomHold](../BE/app/models.py#L227) | Chưa giữ đúng từng loại phòng; các hold còn có thể bị tính vào loại phòng khác. Bổ sung chi tiết giữ phòng theo loại và ngày. |
| P0 | Giá frontend/backend khác nhau | [pricing.ts](../FE/src/lib/checkout/pricing.ts#L4), [booking_service.py](../BE/app/services/booking_service.py#L21) | Frontend cộng 8% + 5%, backend cộng 10%. Ví dụ giá gốc 1.000.000đ: hiển thị 1.130.000đ nhưng đơn lưu 1.100.000đ. Dùng một báo giá từ backend. |
| P0 | Backend chưa xác thực đầy đủ dữ liệu đặt phòng | [views.py](../BE/app/views.py#L281), [booking_service.py](../BE/app/services/booking_service.py#L62) | Zod ở frontend có thể bị bỏ qua khi gọi API trực tiếp. Cần kiểm tra ngày, số lượng, sức chứa, loại phòng, khách hàng và phương thức thanh toán trên server. |
| P0 | Xác thực đang trộn session, bearer token và cookie đọc được bằng JavaScript | [views.py](../BE/app/views.py#L39), [auth_service.py](../BE/app/services/auth_service.py#L106), [authApi.ts](../FE/src/lib/api/authApi.ts#L80) | Token chưa có hạn sử dụng phía server; nhiều API bỏ CSRF trong khi chấp nhận cookie/session. Chuẩn hóa cách xác thực và thu hồi phiên. |
| P0 | Chọn thanh toán chưa tạo giao dịch với nhà cung cấp | [CheckoutForm.tsx](../FE/src/components/booking/CheckoutForm.tsx#L28), [create_booking](../BE/app/services/booking_service.py#L98), [API routes](../BE/app/urls.py) | `card: stripe` hiện là dữ liệu lựa chọn. Bản chạy thử chỉ mở thanh toán tại khách sạn; mở online sau khi có xác nhận từ nhà cung cấp. |
| P0 trước khi mở tài chính | Số dư hiển thị và số dư cho phép rút dùng hai nguồn khác nhau | [get_finance](../BE/app/views_vendor.py#L335), [manage_withdrawals](../BE/app/views_vendor.py#L426) | Một bên dựa vào booking hoàn tất, một bên dựa vào giao dịch doanh thu. Chưa thấy luồng tạo giao dịch doanh thu trong source backend. Cần sổ giao dịch thống nhất. |
| P0 trước khi mở tài chính | Duyệt rút tiền chưa có giao dịch nguyên tử/khóa; module sự kiện có lỗi cú pháp | [views_admin.py](../BE/app/views_admin.py#L266), [withdrawal_events.py](../BE/app/services/withdrawal_events.py#L29) | Có thể duyệt lặp hoặc cập nhật dở dang; module không import được khi xử lý yêu cầu. Tạm đóng chức năng rút tiền đến khi hoàn thiện. |
| P0 | Chưa có bộ kiểm thử tự động bảo vệ luồng chính | [tests.py](../BE/app/tests.py), [FE/package.json](../FE/package.json#L8) | Backend chỉ có file test mẫu; frontend chưa có lệnh test. Bổ sung test nghiệp vụ, đồng thời và E2E theo các rủi ro trên. |
| P0 | Cấu hình mặc định chưa phù hợp triển khai chính thức | [settings.py](../BE/BE/settings.py#L74) | DEBUG mặc định bật, secret dự phòng trong source, chưa cấu hình cookie bảo mật/HTTPS đầy đủ. Tách cấu hình môi trường và kiểm tra lúc khởi động. |
| P1 | Trạng thái booking cho phép chuyển tùy ý giữa các giá trị hợp lệ | [views_vendor.py](../BE/app/views_vendor.py#L218) | Có thể chuyển đơn đã hủy thành hoàn tất. Định nghĩa quy tắc chuyển trạng thái và lưu lịch sử. |
| P1 | Có model/quản trị review và promotion, chưa có đủ luồng khách hàng sử dụng | [models.py](../BE/app/models.py#L154), [API routes](../BE/app/urls.py) | Hoàn thiện đánh giá sau lưu trú và áp mã giảm giá trên server trong giai đoạn tăng trưởng. |
| P1 | Tìm kiếm tải dữ liệu rồi lọc bằng Python; sitemap còn URL mẫu | [hotel_repository.py](../BE/app/repositories/hotel_repository.py#L35), [hotel_service.py](../BE/app/services/hotel_service.py#L33), [sitemap.ts](../FE/src/app/sitemap.ts) | Chuyển lọc/sắp xếp/phân trang xuống database; sitemap phản ánh trang thật và khách sạn đã duyệt. |
| P1 | Cài đặt chưa tái lập được theo tài liệu | [README](../README.md#L70), [requirements.txt](../requirements.txt), [BE/package.json](../BE/package.json) | README trỏ tới requirements trong BE nhưng file nằm ở root; thư viện Python chưa khóa phiên bản; script backend phụ thuộc Windows. Chuẩn hóa bootstrap và phiên bản runtime. |

P0: chặn mốc phát hành có liên quan. P1: hoàn thiện để giảm thao tác thủ công và hỗ trợ tăng trưởng. P2: mở rộng sau khi có số liệu sử dụng.

## 3. Sản phẩm ở mốc chạy thử

### Khách hàng

- Tìm theo địa điểm, ngày và số khách; kết quả dùng cùng nguồn tồn phòng với checkout.
- Xem ảnh thật, loại phòng, sức chứa, giá từng đêm, các khoản phí và chính sách hủy trước khi đặt.
- Nhận báo giá do server tính và giữ đúng loại phòng trong 10 phút; biết rõ khi hết hạn hoặc hết phòng.
- Tạo đơn một lần khi nhấn lại nút hoặc gửi lại yêu cầu sau lỗi mạng.
- Phân biệt rõ “đã gửi yêu cầu”, “khách sạn đã xác nhận” và “đã thanh toán”.
- Xem đơn, yêu cầu hủy theo chính sách và nhận email khi trạng thái thay đổi.
- Trang kết quả lấy trạng thái đơn từ API có kiểm tra quyền truy cập. Tham số trên URL chỉ dùng để định vị đơn.

### Chủ khách sạn

- Khai báo thông tin, ảnh và các loại phòng; admin duyệt trước khi hiển thị công khai.
- Quản lý lịch giá/tồn phòng, ngày ngừng bán và đặt phòng từ kênh khác trong phần phòng đã cấp cho nền tảng.
- Xem và xác nhận/từ chối yêu cầu; ghi nhận nhận phòng, trả phòng và khách không đến.
- Có danh sách đơn cần xử lý, bộ lọc, phân trang, xuất CSV và lịch sử thao tác.
- Quy định thời hạn xác nhận, khởi điểm đề xuất 30 phút trong giờ vận hành; đơn quá hạn được xử lý theo chính sách đã thông báo.

### Đội vận hành

- Duyệt khách sạn, hỗ trợ tra cứu đơn và xử lý hủy có lý do/lịch sử.
- Nhận cảnh báo đơn chưa được xử lý, email lỗi và lỗi hệ thống.
- Có hướng dẫn xử lý khách không nhận được xác nhận, hết phòng ngoài hệ thống và đối tác chậm phản hồi.
- Có trang liên hệ, điều khoản đặt phòng, chính sách hủy/hoàn và bảo vệ dữ liệu phù hợp với cách vận hành.

### Quy tắc tiền ở giai đoạn này

Thanh toán tại khách sạn nghĩa là nền tảng chưa thu tiền của khách. Booking hoàn tất chỉ có thể tạo khoản hoa hồng phải thu từ đối tác theo hợp đồng; không tự tạo số dư để đối tác rút tiền. Tạm đóng các lựa chọn thanh toán online và giao diện/API rút tiền bằng cấu hình tính năng phía server.

## 4. Kiến trúc đề xuất

Giữ Next.js, Django và PostgreSQL; tổ chức backend theo module nghiệp vụ: Identity, Properties, Inventory, Booking, Payments, Finance, Notifications và Operations. Service xử lý quy tắc nghiệp vụ/giao dịch; view xử lý HTTP, quyền truy cập và dữ liệu đầu vào.

```mermaid
flowchart LR
    U[Khách / Đối tác / Admin] --> W[Next.js qua HTTPS]
    W --> A[Django API cùng origin]
    A --> D[(PostgreSQL)]
    A --> O[Kho ảnh tương thích S3]
    D --> J[Worker + Outbox]
    J --> E[Dịch vụ email]
    J --> P[Cổng thanh toán ở mốc thương mại]
    P --> H[Webhook có xác thực]
    H --> A
    R[Redis cho hàng đợi / giới hạn tần suất] --- J
    R --- A
```

Các quyết định kỹ thuật:

1. **PostgreSQL là nguồn dữ liệu chuẩn cho tồn kho và tiền.** Phát triển/test các luồng đồng thời trên PostgreSQL; SQLite hiện là cấu hình dự phòng nên không đủ để chứng minh tính đúng của khóa giao dịch.
2. **Một cách xác thực cho ứng dụng web:** ưu tiên Django session với cookie `HttpOnly`, `Secure`, `SameSite` phù hợp; CSRF cho API thay đổi dữ liệu. Proxy Next.js phải chuyển tiếp cookie/CSRF đúng cả ở trình duyệt và SSR. Di chuyển toàn bộ chỗ dùng token cũ và kiểm thử đăng nhập/đăng xuất/đặt lại mật khẩu.
3. **Một nguồn báo giá:** backend trả `quote_id`, tiền từng đêm, tổng tiền, thời hạn và chính sách áp dụng. Frontend hiển thị kết quả này. Booking lưu bản chụp báo giá; việc thay giá về sau không sửa đơn cũ.
4. **Khóa tồn theo loại phòng/ngày:** khóa các dòng trong thứ tự cố định, kiểm tra đủ phòng cho toàn bộ số đêm rồi giữ/chuyển sang đặt chính thức trong cùng transaction. Ràng buộc database bảo vệ số lượng không âm và không vượt tồn.
5. **Giữ phòng có chủ sở hữu và vòng đời:** ID ngẫu nhiên do server cấp; chỉ chủ sở hữu được dùng. Tiêu thụ hold tối đa một lần, không chấp nhận hold hết hạn. Đếm tồn bỏ qua hold hết hạn ngay cả khi worker dọn dẹp chậm.
6. **Trạng thái đơn tách khỏi thanh toán:** mọi chuyển trạng thái đi qua service với bảng chuyển hợp lệ, phân quyền và lịch sử. Trạng thái thanh toán cập nhật dựa vào bằng chứng giao dịch.
7. **Outbox cho việc gửi email:** lưu sự kiện trong cùng transaction tạo/sửa đơn; worker gửi sau commit, có retry và chống gửi lặp. Lỗi dịch vụ email không làm mất đơn hoặc kéo dài khóa tồn.
8. **Ảnh do đối tác tải lên kho ảnh:** giới hạn kích thước/định dạng, kiểm tra quyền sở hữu, xử lý ảnh và dùng CDN khi cần. Chuẩn hóa cấu hình ảnh của Next.js theo kho ảnh đã chọn.
9. **Quan sát và phục hồi:** log có request ID/booking ID, loại bỏ mật khẩu/token/dữ liệu nhạy cảm; theo dõi lỗi, thời gian đáp ứng, hàng đợi và backup. Cấu hình production thiếu secret/database phải dừng khởi động.

## 5. Dữ liệu cần bổ sung hoặc chuẩn hóa

| Nhóm | Thay đổi tối thiểu | Ràng buộc chính |
| --- | --- | --- |
| Tồn phòng | `RoomInventoryDay`: loại phòng, ngày, số phòng được cấp, phòng khóa bán; bảng phân bổ hold/booking theo ngày | Duy nhất `(room_type, date)`; tổng giữ/đặt không vượt lượng được bán; cập nhật nguyên tử |
| Giá | `RatePlan`/giá theo ngày và `BookingQuote` có hạn, danh sách phòng, tiền/phí/chính sách chụp lại | Tiền VND dùng số nguyên; mức phí là cấu hình đã được chủ sản phẩm chốt; server tự tính |
| Giữ phòng | Hold + các dòng loại phòng/số lượng/ngày; chủ sở hữu; `active/consumed/expired/released` | Có thời hạn; một lần tiêu thụ; chuyển hold sang booking không tăng gấp đôi tồn đã dùng |
| Đặt phòng | Ngày nhận/trả dùng `DateField`; booking/room lines liên kết quote; chính sách và lịch sử trạng thái | `check_out > check_in`; số lượng dương; kiểm tra sức chứa; cùng idempotency key và payload trả cùng kết quả |
| Thanh toán | `PaymentAttempt`, sự kiện nhà cung cấp và `Refund` | Mã giao dịch/sự kiện duy nhất; đối chiếu số tiền, VND, đơn hàng và trạng thái |
| Tài chính | Sổ giao dịch có bút toán doanh thu, hoa hồng, hoàn tiền, công nợ và chi trả; liên kết booking/payment/payout | Số dư suy ra từ sổ thống nhất; điều chỉnh bằng bút toán bù; chống ghi nhận/chi trả lặp |
| Vận hành | `AuditLog`, `NotificationOutbox`, cấu hình tính năng | Lưu người thao tác, thời điểm, trước/sau, lý do; phân quyền đọc và che dữ liệu nhạy cảm |

Migration dữ liệu phải có báo cáo ngày/đơn không hợp lệ, kế hoạch xử lý được xác nhận và bản sao lưu. Thêm cột mới, chuyển dữ liệu có kiểm tra, đổi luồng đọc/ghi rồi mới bỏ cột cũ khi an toàn. Không tự đoán lại lịch sử thanh toán hoặc biến booking cũ thành tiền đã thu.

Mô hình một tài khoản/một khách sạn được giữ cho pilot. Sau đó có thể chuyển sang `PropertyMembership` với vai trò chủ sở hữu, quản lý, lễ tân và tài chính để hỗ trợ chuỗi khách sạn.

## 6. Roadmap có tiêu chí hoàn thành

| Giai đoạn | Thời gian | Công việc chính | Điều kiện hoàn thành |
| --- | --- | --- | --- |
| 0. Tạo nền tảng tái lập | Tuần 1 | Sửa lỗi cú pháp; thống nhất runtime và dependency; sửa README/script; CI; môi trường PostgreSQL dev/test; tách settings; đóng tính năng tài chính chưa sẵn sàng | Máy sạch cài/chạy được theo tài liệu; CI kiểm tra Python toàn bộ, Django, lint/typecheck/build; không phụ thuộc secret của máy cá nhân |
| 1. Làm đúng lõi đặt phòng | Tuần 2–4 | Tồn theo ngày/loại phòng; quote; kiểm tra input; hold; idempotency; trạng thái đơn; chuẩn hóa session/CSRF; kiểm tra quyền theo khách sạn | Gửi đồng thời nhiều yêu cầu vẫn không bán quá tồn; giá hiển thị bằng giá lưu; hết hạn/hủy giải phóng đúng; truy cập chéo bị chặn |
| 2. Hoàn thiện để có khách dùng | Tuần 5–6 | Lịch giá/tồn extranet; thao tác đơn admin/vendor; email qua outbox; ảnh thật; luồng hủy; mobile; phân trang; môi trường staging, giám sát, backup/restore và triển khai | E2E chạy được luồng khách–đối tác–admin trên staging; kiểm thử restore thành công; đội vận hành có hướng dẫn và khách sạn đã nhập dữ liệu thật |
| 3. Pilot và sửa theo sử dụng | Tuần 7–8 | Onboard 5–10 đối tác; thử luồng trên thiết bị thật; mở khách theo giới hạn; kiểm tra tồn/đơn hằng ngày; sửa lỗi và quan sát funnel | Có bằng chứng vận hành liên tục 14 ngày trong phạm vi pilot; không còn lỗi nghiêm trọng về đơn/tồn/quyền; xử lý hỗ trợ theo thời hạn cam kết |
| 4. Hoàn thiện dòng tiền | Tuần 9–12 | Một cổng thanh toán phù hợp hợp đồng; webhook; thanh toán đến muộn; hoàn tiền; sổ giao dịch; đối soát; chi trả có bằng chứng; kiểm thử đồng thời và lỗi nhà cung cấp | Sandbox và các giao dịch thật có kiểm soát khớp tiền/đơn/sổ; callback trùng/sai chữ ký không ghi nhận tiền; hoàn/chi trả không lặp |
| 5. Mở thương mại giới hạn | Tuần 13–14 | Diễn tập sự cố; kiểm tra dữ liệu chuyển đổi; phân quyền tài chính; thử chi trả; hoàn thiện báo cáo và hỗ trợ; tăng dần đối tác/lưu lượng | Đạt toàn bộ điều kiện phát hành bên dưới, có người phụ trách đối soát và có thể quay về bản phát hành ổn định |

Nếu chỉ có một lập trình viên, dùng backlog và điều kiện nghiệm thu làm chuẩn; cần lập lại lịch theo năng lực thực tế, dự trù khoảng 4–6 tháng cho toàn bộ phạm vi thương mại trên.

## 7. Backlog ưu tiên cho hai tuần đầu

| Mã | Mức | Hạng mục | Phụ trách đề xuất | Nghiệm thu |
| --- | --- | --- | --- | --- |
| B01 | P0 | Chốt quy tắc giữ phòng, xác nhận, hủy, giá/phí và nguồn phòng cấp cho nền tảng | Sản phẩm + BE + vận hành | Có ví dụ cụ thể cho đặt nhiều đêm, nhiều loại phòng, hủy, hết hạn và khách không đến |
| B02 | P0 | Sửa `withdrawal_events.py`, kiểm tra cú pháp tất cả module; đóng online/rút tiền chưa sẵn sàng | BE + FE | Import được; thao tác tài chính chưa mở bị chặn ở server và không xuất hiện trong luồng khách |
| B03 | P0 | Chuẩn hóa requirements, runtime, script cài đặt; chọn một quy trình npm lockfile/workspace | BE + FE | Cài sạch và build trên CI theo đúng README; kiểm tra lệch lockfile |
| B04 | P0 | Thiết lập PostgreSQL cho test, settings dev/staging/prod và pipeline kiểm tra | BE | Thiếu cấu hình production thì không khởi động; test không dùng database thật |
| B05 | P0 | Kiểm tra input trên backend, chuẩn lỗi API và kiểm thử gọi trực tiếp | BE | Ngày sai, quantity âm/0, phòng thuộc khách sạn khác, vượt sức chứa và trường thiếu đều bị từ chối rõ ràng |
| B06 | P0 | API báo giá, chụp chính sách và đổi frontend sang đọc báo giá | BE + FE | Cùng một lựa chọn cho cùng tổng tiền ở checkout, booking và email |
| B07 | P0 | Thiết kế/migration tồn theo ngày và hold theo loại phòng | BE | Có unique/check constraints; dữ liệu khởi tạo đúng lượng phòng đã cấp; không còn công thức tồn giả lập |
| B08 | P0 | Viết test tranh chấp phòng cuối và test tồn theo nhiều đêm | BE + QA | Test chạy trên PostgreSQL, thể hiện lỗi cũ và bảo vệ luồng sau sửa |
| B09 | P0 | Chuẩn hóa session, CSRF và chính sách mật khẩu/thu hồi phiên | BE + FE | Đăng nhập/SSR/đăng xuất/reset mật khẩu hoạt động; phiên đã thu hồi không gọi API được; tài khoản bị khóa bị từ chối |
| B10 | P0 | Chốt người vận hành và onboarding đối tác pilot; bắt đầu thủ tục cổng thanh toán | Sản phẩm/vận hành | Có đối tác cam kết tồn phòng, chính sách hủy, đầu mối xác nhận và khung giờ hỗ trợ |

B06 phụ thuộc B01. B07 phụ thuộc B01/B04. B08 và triển khai cơ chế khóa tồn đi cùng B07. B09 cần hoàn thành trước khi mở staging cho người dùng ngoài nhóm phát triển. Các hạng mục này khởi động trong hai tuần đầu; phần inventory/booking tiếp tục đến hết tuần 4 theo roadmap.

## 8. Hoàn thiện thanh toán và tài chính

Chọn một nhà cung cấp sau khi xác nhận điều kiện thương nhân, phương thức thanh toán, phí và cơ chế hoàn tiền; VNPay hoặc MoMo là các phương án cần đánh giá cho thị trường mục tiêu.

Luồng bắt buộc:

1. Server tạo yêu cầu thanh toán từ booking/quote đã kiểm tra; khách chuyển sang trang thanh toán do nhà cung cấp quản lý.
2. Webhook kiểm tra chữ ký, đối chiếu merchant/order/số tiền/tiền tệ; lưu sự kiện và chống xử lý trùng. Trang quay về của trình duyệt chỉ hiển thị trạng thái lấy từ API.
3. Cập nhật thanh toán, booking, tồn và sổ giao dịch theo quy tắc nhất quán. Nếu thanh toán đến khi hold đã hết và phòng đã bán, không tự xác nhận vượt tồn; đưa sang luồng hoàn tiền hoặc xử lý đã định nghĩa.
4. Hoàn tiền có yêu cầu, mã tham chiếu, trạng thái và bằng chứng nhà cung cấp. Gửi lại yêu cầu không hoàn hai lần; xử lý được webhook trùng hoặc sai thứ tự.
5. Đối soát hằng ngày giữa nhà cung cấp, Payment và sổ giao dịch; đưa chênh lệch vào danh sách xử lý có người phụ trách.
6. Chỉ tính khoản phải trả đối tác cho tiền nền tảng đã thực thu, sau khi trừ phí/hoa hồng/hoàn tiền và đạt điều kiện lưu trú/thời hạn đã thỏa thuận.
7. Yêu cầu chi trả giữ trước số dư trong giao dịch có khóa; tách `requested`, `approved`, `processing`, `paid`, `failed/rejected`. `Approved` chưa đồng nghĩa đã chuyển tiền.
8. Chi trả thủ công ở quy mô đầu có thể dùng được nếu có người kiểm tra độc lập, mã chuyển khoản, chứng từ và đối soát. Chỉ đánh dấu `paid` khi có bằng chứng chuyển tiền; không tự động gọi API chuyển tiền trong giai đoạn đầu.

## 9. Điều kiện phát hành và kiểm thử

### Trước pilot

- Có một phòng cuối, 20 yêu cầu đồng thời cùng đêm: tổng giữ/đặt hợp lệ không vượt một. Kiểm tra cả nhiều loại phòng, nhiều đêm, ngày nhận/trả liền nhau, hold hết hạn và hủy cùng lúc xác nhận.
- Một idempotency key gửi lại sau timeout trả cùng đơn; đổi payload với key cũ bị từ chối. Không tạo đơn lặp hoặc trừ tồn hai lần.
- Giá checkout, booking, email và extranet giống nhau; giá/phí và chính sách đều lấy từ bản chụp server.
- Khách chỉ xem/sửa đơn của mình. Vendor A không đọc/sửa phòng, đơn, ảnh hoặc tài chính của vendor B khi gọi API trực tiếp. Admin có lịch sử thao tác.
- Tài khoản bị khóa/phiên bị thu hồi bị từ chối; CSRF, rate limit đăng nhập/reset và kiểm tra mật khẩu hoạt động theo thiết kế.
- E2E gồm xác nhận email, đăng nhập, tìm/chọn phòng, đặt, vendor xác nhận, khách xem/hủy, thông báo và trường hợp lỗi mạng/email.
- Kiểm tra luồng chính ở 320, 375, 768, 1024 và 1440px: không tràn ngang ngoài vùng bảng có cuộn chủ đích, nút dễ chạm, form có nhãn/lỗi rõ và hỗ trợ bàn phím. Có kiểm tra iOS Safari/Android Chrome.
- CI chạy kiểm tra cú pháp toàn bộ Python, Django checks, kiểm tra migration thiếu, test nghiệp vụ trên PostgreSQL, frontend lint/typecheck/build và E2E trọng yếu. Lint phải là bước chặn riêng vì `next.config.ts` hiện bỏ qua lint trong build.
- Production sử dụng HTTPS, secret riêng, DEBUG tắt, cookie bảo mật, allowlist host/origin và quyền database phù hợp. Kiểm tra `check --deploy` với cấu hình triển khai thực.
- Đã phục hồi database và ảnh trên môi trường độc lập; có backup ngoài máy chủ ứng dụng, thời gian lưu bản sao và người nhận cảnh báo backup lỗi.
- Có hướng dẫn rollback phiên bản và xử lý migration tương thích; đơn đang tồn tại vẫn đọc được sau đổi phiên bản.
- Tính năng chưa đủ điều kiện bị đóng ở server; không còn nút dẫn khách vào luồng chưa hoạt động.

### Trước mở thanh toán/chi trả

- Test chữ ký sai, callback trùng/sai thứ tự, sai số tiền/VND, timeout, thanh toán sau hết hold và hoàn tiền gửi lặp.
- Hai yêu cầu rút hoặc hai người duyệt đồng thời không làm âm số dư, không tạo hai khoản chi cho một yêu cầu.
- Sổ giao dịch truy được từ đơn đến khoản thu, hoa hồng, hoàn và khoản chi; số dư trên mọi màn hình khớp cùng nguồn.
- Thử đầy đủ thu/hoàn/chi trả với khoản tiền nhỏ theo quy trình đã thống nhất; đối soát không còn chênh lệch chưa giải thích.
- Có quy trình xử lý nhà cung cấp ngừng hoạt động, khách bị trừ tiền nhưng chưa có xác nhận, hủy sau thu tiền và giao dịch chưa rõ kết quả.

## 10. Chỉ số theo dõi

Các số dưới đây là mục tiêu đề xuất, chưa phải kết quả đã đo của app:

| Chỉ số | Mục tiêu ban đầu | Cách dùng |
| --- | --- | --- |
| Bán vượt lượng phòng đã cấp cho nền tảng | 0 | Phát hiện xung đột tồn và kiểm tra cả cập nhật từ khách sạn |
| Đơn lặp/thu hoặc chi trùng | 0 | Đối chiếu idempotency, mã giao dịch và sổ giao dịch |
| Thời gian phản hồi API p95 | Tìm kiếm dưới 1 giây; tạo đơn dưới 2 giây với dữ liệu pilot và 50 người dùng đồng thời | Đo trên staging có cấu hình gần production; không tính thời gian khách thao tác tại cổng thanh toán |
| Sẵn sàng dịch vụ | Hướng tới 99,5%/tháng ở giai đoạn thương mại giới hạn | Cần đo thực tế và điều chỉnh hạ tầng theo ngân sách; một VPS có rủi ro gián đoạn chung |
| Mất dữ liệu tối đa / thời gian phục hồi | Pilot: RPO 24 giờ, RTO 4 giờ; trước thu tiền: RPO 15 phút, RTO 2 giờ | Chọn backup/PITR phù hợp và chứng minh bằng diễn tập phục hồi |
| Phản hồi đối tác | Mục tiêu trong 30 phút ở khung giờ đã cam kết | Cảnh báo và chuyển đội hỗ trợ khi quá hạn |
| Funnel đặt phòng | Đo xem chi tiết → chọn phòng → checkout → gửi đơn → xác nhận → lưu trú | Lấy baseline trong pilot rồi ưu tiên cải thiện bước rơi nhiều nhất |
| Chênh lệch đối soát | Không còn khoản chênh chưa giải thích khi chốt kỳ | Đội vận hành tài chính kiểm tra hằng ngày khi có thu tiền |

## 11. Nguồn lực và hạ tầng

- Một lập trình viên chính backend/inventory/payment, một người chính frontend/tích hợp; cùng kiểm tra các thay đổi chạm đơn và tiền.
- QA bán thời gian từ tuần 1, tăng thời lượng trước các mốc pilot và thanh toán.
- Một đầu mối sản phẩm/vận hành để chốt chính sách, hợp tác khách sạn, kiểm tra tồn phòng và hỗ trợ khách.
- Pilot: Next.js + Django qua reverse proxy, PostgreSQL, worker/Redis khi mở outbox, kho ảnh, backup ngoài máy chủ, email và theo dõi lỗi. Có thể đóng gói Docker Compose để thống nhất môi trường.
- Khi thu tiền: ưu tiên PostgreSQL có backup liên tục/PITR hoặc dịch vụ quản lý phù hợp mục tiêu phục hồi; tách môi trường staging/production, quyền truy cập và thông tin nhà cung cấp.
- Ngân sách hạ tầng dự phòng ban đầu: khoảng 2–5 triệu đồng/tháng cho quy mô nhỏ, cần xác nhận theo nhà cung cấp và yêu cầu backup. Đây là khoản lập kế hoạch, chưa phải báo giá; chưa tính nhân sự, phí thanh toán, marketing và hỗ trợ.

## 12. Phát triển sau mốc thương mại

Chọn theo dữ liệu sử dụng và nhu cầu đối tác:

| Ưu tiên | Nâng cấp | Giá trị và điều kiện |
| --- | --- | --- |
| P1 | Review từ khách đã lưu trú, báo cáo nội dung và phản hồi đối tác | Tăng độ tin cậy; một đánh giá/đơn đủ điều kiện, điểm tổng hợp từ dữ liệu thật |
| P1 | Khuyến mãi có hạn mức, điều kiện và lịch sử sử dụng | Tăng chuyển đổi; áp giá trên backend, giới hạn lượt dùng an toàn khi đồng thời |
| P1 | SEO khách sạn/địa điểm, sitemap động, metadata và nội dung thật | Thu hút khách có nhu cầu; loại URL mẫu và kiểm soát trang lọc được index |
| P1 | Tối ưu mobile và giảm animation/tài nguyên theo số liệu | Giảm bỏ checkout; đo tốc độ, lỗi form và khả năng thao tác trên thiết bị thật |
| P2 | Một đối tác nhiều khách sạn, nhân viên và vai trò | Phục vụ chuỗi khách sạn; chuyển sang membership và kiểm thử quyền theo từng cơ sở |
| P2 | PMS/channel manager, đồng bộ lịch/phòng/giá | Giảm cập nhật thủ công và xung đột ngoài nền tảng; cần hợp đồng/API đối tác và cơ chế xử lý lệch dữ liệu |
| P2 | Báo cáo công suất, doanh thu, đặt lại và khách quay lại | Hỗ trợ quyết định kinh doanh sau khi sự kiện/đơn/tiền đã đáng tin cậy |
| P2 | Tiếng Anh, tiền tệ hiển thị và các kênh tiếp cận bổ sung | Mở rộng thị trường khi có nhu cầu; luôn phân biệt tiền hiển thị với tiền thanh toán/đối soát |

Native mobile, loyalty, gợi ý bằng AI và tìm kiếm chuyên dụng chỉ đưa vào kế hoạch riêng khi có nhu cầu đã đo, người phụ trách và ngân sách. Nền tảng hiện tại có thể phục vụ web responsive và mở rộng module trước khi cần tách dịch vụ.

## 13. Kết quả kiểm tra dùng để lập kế hoạch

- Phân tích AST 40 file Python: 1 lỗi cú pháp tại `BE/app/services/withdrawal_events.py:29`.
- `python -B manage.py check`: không báo lỗi chặn khởi động, có 13 cảnh báo về `DEFAULT_AUTO_FIELD`. Check này không import mọi module được gọi muộn, nên không phát hiện lỗi ở module sự kiện rút tiền.
- `python -B manage.py check --deploy`: 19 cảnh báo gồm 13 cảnh báo model và 6 cảnh báo cấu hình bảo mật trên môi trường cục bộ mặc định. Kết quả này không mô tả cấu hình của website đang triển khai ngoài môi trường hiện tại.
- Python cục bộ 3.14.6, Django đang cài 5.0.14; phần đầu settings ghi được tạo bởi Django 6.0.5, còn requirements chưa khóa phiên bản. Cần chọn và kiểm thử lại một bộ phiên bản được hỗ trợ thống nhất.
- `FE/package-lock.json` ghi Next.js 15.5.18, React 19.1.0. Chưa cài dependency Node trong workspace nên chưa chạy lint/typecheck/build hoặc trình duyệt.
- Chưa có kết quả test nghiệp vụ, E2E, tải hoặc đối soát thực tế. Những kiểm tra trong mục 9 là việc cần thực hiện khi triển khai roadmap.

Các kết quả trong mục này thuộc bước lập kế hoạch ban đầu. Xem IMPLEMENTATION_STATUS.md để biết những phần đã được triển khai và kiểm tra sau đó; chưa triển khai lên máy chủ bên ngoài.
