# BookingHotel

Ứng dụng đặt phòng với Next.js, React, Django và PostgreSQL. Có khu vực khách hàng, extranet cho chủ khách sạn và admin.

Phiên bản hiện tại tập trung luồng **thanh toán tại khách sạn**: báo giá theo ngày do backend tính, giữ phòng 10 phút, đặt phòng chống gửi trùng, xác nhận/hủy có lịch sử và email qua hàng đợi lưu trong database. Thanh toán online và chi trả đối tác đang đóng ở cả giao diện và API.

- [Kế hoạch phát triển](docs/DEVELOPMENT_PLAN.md)
- [Những phần đã triển khai và hướng nâng cấp](docs/IMPLEMENTATION_STATUS.md)

## Chạy trên máy phát triển

Yêu cầu Node.js 22 LTS và Python 3.12+; PostgreSQL 14+ cho kiểm thử đồng thời và vận hành. Runtime đã kiểm tra cục bộ gồm Python 3.14 / Django 5.2 LTS. Root `package-lock.json` là lockfile npm duy nhất; `requirements.txt` ở root chứa dependency backend.

```sh
npm run setup
```

Lệnh tạo `BE/.venv`, cài Python/npm dependency và tạo `BE/.env`, `FE/.env.local` nếu chưa có. Secret phát triển được sinh ngẫu nhiên; file môi trường hiện có được giữ nguyên. Lệnh không tự migrate một database đã cấu hình.

Sửa `BE/.env`, trỏ vào database phát triển riêng:

```dotenv
APP_ENV=development
DEBUG=True
DATABASE_URL=postgresql://USER:PASSWORD@localhost:5432/bookinghotel_dev?sslmode=disable
FRONTEND_URL=http://localhost:3000
EMAIL_DELIVERY_BACKEND=console
```

```sh
npm run migrate
npm run dev
```

Frontend: `http://localhost:3000`. API: `http://127.0.0.1:8000/api/`. `npm run dev` chạy cả frontend, API và worker gửi email. Worker console in email phát triển vào terminal; triển khai dùng Resend.

Nếu chưa có PostgreSQL, bỏ trống `DATABASE_URL` để xem thử bằng SQLite. Các test về khóa/tranh chấp phải chạy trên PostgreSQL.

## Dữ liệu demo

Chỉ chạy trên database phát triển/test riêng. Command sẽ đặt lại mật khẩu cho ba tài khoản demo và giữ dữ liệu đặt phòng đã có.

```powershell
# PowerShell
$env:DEMO_PASSWORD = "Choose-a-local-demo-password-123!"
npm run seed:demo
```

```sh
# macOS / Linux
DEMO_PASSWORD='Choose-a-local-demo-password-123!' npm run seed:demo
```

Tài khoản `demo.customer@example.test`, `demo.vendor@example.test`, `demo.admin@example.test` dùng mật khẩu vừa đặt. Khách sạn demo ở `/hotel/demo-ha-noi/`. Trên database mới, seed tạo một đơn mẫu đã hoàn tất cho tài khoản admin để thử ưu đãi khách quay lại; tài khoản customer chưa có lịch sử hoàn tất. Seed lại giữ nguyên đơn và giá đã lưu. Command bị chặn trong staging/production.

## Kiểm tra

```sh
python scripts/check_python.py
npm run check:backend
npm run lint
npm run typecheck
npm run build
```

Backend dùng database test độc lập, không dùng dữ liệu ứng dụng. Đặt `TEST_DATABASE_URL` vào PostgreSQL cục bộ/test mà tài khoản được phép tạo database test:

```powershell
$env:TEST_DATABASE_URL = "postgresql://USER:PASSWORD@localhost:5432/bookinghotel_test_host?sslmode=disable"
npm run test:backend
```

Tên database do test tạo là `test_bookinghotel`; không trỏ biến test vào máy chủ production. Nếu không cấu hình URL test, bộ test chạy SQLite và bỏ qua các test khóa/tranh chấp dành riêng cho PostgreSQL.

Test trình duyệt cần API đang chạy và dữ liệu demo. Dùng cùng `DEMO_PASSWORD` đã seed:

```sh
npx playwright install chromium
npm run test:e2e
```

Chạy lệnh cài browser từ thư mục `FE`. Playwright tự chạy frontend ở `127.0.0.1:3000`; có thể đặt `E2E_BASE_URL` để dùng frontend đang chạy. Test kiểm tra gửi lại sau mất phản hồi, khôi phục khi tải lại trang, giá, khách sạn xác nhận đơn, hủy, trạng thái thật và tràn ngang từ 320px đến 1440px. Các test hủy đơn do mình tạo và giải phóng lượt giữ phòng khi kết thúc để hạn chế ảnh hưởng lần chạy sau.

Để kiểm thử đúng bản production, chạy `npm run build`, dừng frontend đang dùng cổng 3000 rồi chạy:

```powershell
# PowerShell
$env:E2E_SERVER_MODE = "production"
npm run test:e2e
```

```sh
# macOS / Linux
E2E_SERVER_MODE=production npm run test:e2e
```

Chế độ production dùng `next start` với thư mục `.next` vừa build, không tái sử dụng dev server. Mặc định Playwright vẫn dùng dev server với thư mục riêng `.next-e2e`.

CI trong `.github/workflows/ci.yml` chạy kiểm tra Python, migration, test PostgreSQL, lint, typecheck, build và Playwright trên bản production với database dùng riêng cho CI. Các lỗi `any` thừa kế được ghi số lượng theo file trong `FE/eslint-suppressions.json`; không nới quy tắc lint toàn dự án. Các lỗi mới vượt baseline vẫn làm CI thất bại.

## Hợp đồng API đặt phòng

1. Đăng nhập qua `POST /api/auth/login/`; trình duyệt dùng session cookie `HttpOnly`. Mọi thao tác thay đổi dữ liệu cần CSRF từ `GET /api/csrf/`.
2. `POST /api/quotes/` với khách sạn, ngày, khách và `room_selections`; trả `quote_id`, giá/chính sách chụp lại và thời hạn.
3. `POST /api/holds/` với `quote_id`; chỉ tài khoản sở hữu được giữ/dùng phòng. Giá và thời hạn giữ không đổi khi gửi lại cùng báo giá.
4. `POST /api/bookings/` với `quote_id`, `hold_id`, `idempotency_key`, `customer` và `payment: {"method":"pay_at_hotel","provider":"manual"}`. Gửi lại cùng key/nội dung trả cùng đơn; đổi nội dung với key cũ trả 409.
5. Đọc đơn qua `/api/bookings/my/`, `/api/bookings/{id}/`; hủy qua `POST /api/bookings/{id}/cancel/` theo chính sách lưu trên đơn. Tra cứu không đăng nhập chỉ phục vụ các đơn khách vãng lai cũ bằng mã đơn + thông tin liên hệ.

Tiền API luôn là VND và trạng thái là mã ổn định (`pending`, `confirmed`...). Frontend chịu trách nhiệm dịch và hiển thị tiền quy đổi. Mức thuế/phí mặc định 10% giữ theo quy tắc backend cũ, cấu hình qua `BOOKING_TAX_RATE`; cần chốt chính sách kinh doanh trước khi mở khách thật.

## Đặt giá phòng hàng loạt

Tại `/extranet/hotels/rooms/`, chọn loại phòng rồi mở **Đặt giá hàng loạt**. Chọn ngày bắt đầu, ngày kết thúc, các thứ trong tuần và giá mỗi đêm; xem số ngày sẽ đổi trước khi áp dụng. Khoảng ngày tính cả hai đầu, tối đa 90 ngày mỗi lần, từ hôm nay đến 365 ngày tới theo giờ Việt Nam. Giá là số nguyên từ 1 đến 1.000.000.000 VND. Bản nháp được giữ khi có lỗi; thao tác lưu ngày và lưu hàng loạt dùng chung khóa giao diện.

Trong **Cách đặt giá**, có thể tăng 1–100%, giảm 1–99% hoặc đặt bằng giá gốc của loại phòng. Giá xem trước được làm tròn đến đồng (0,5 làm tròn lên). Khi lưu, hệ thống ghi giá cụ thể cho từng ngày đã chọn. Gửi lại không cộng dồn và thay đổi giá gốc sau đó không tự cập nhật các ngày này.

`PUT /api/vendor/inventory/prices/` yêu cầu session đối tác, CSRF và JSON có năm trường bắt buộc: `room_type_id`, `start_date`, `end_date`, `weekdays`, `nightly_rate`. Ngày dùng `YYYY-MM-DD`; `weekdays` là danh sách số nguyên không trùng từ `0` (thứ Hai) đến `6` (Chủ nhật), có ít nhất một ngày khớp trong khoảng. Khi tính từ giá gốc, gửi thêm cả `expected_base_price` và `adjustment_percent` (số nguyên từ -99 đến 100, dùng 0 để đặt bằng giá gốc). Server trả 409 nếu giá gốc thay đổi và 400 nếu `nightly_rate` khác giá tính lại hoặc vượt giới hạn. Không nhận trường tồn phòng hoặc trường ngoài hợp đồng. Response trả `room_type_id`, `nightly_rate`, `updated_days` và `updated_dates` tăng dần; số ngày gồm cả ngày đã có cùng giá, nên gửi lại cùng yêu cầu có kết quả ổn định.

Cập nhật nguyên tử dưới khóa khách sạn: chỉ đổi `price` của các ngày được chọn, giữ nguyên mọi trường số phòng, khóa bán và phiên bản, kể cả dòng cũ `total_rooms=NULL`. Ngày chưa có dòng riêng được tạo với tổng lượng cấp từ loại phòng; tồn khả dụng tiếp tục trừ các lượt giữ/đơn hiện có. Nếu một bước ghi lỗi, toàn bộ đợt được hoàn tác. Giá đã đặt là giá riêng cho đêm đó, thay thế công thức giá mặc định; báo giá mới dùng đúng giá này, còn báo giá đã phát hành, lượt giữ và đơn cũ giữ nguyên giá đã chụp. Không cần migration mới.

## Điều kiện khuyến mãi

Đối tác tạo/sửa mã tại `/extranet/promotions/` hoặc API `/api/vendor/promotions/` và `PATCH /api/vendor/promotions/{id}/`. Các điều kiện tùy chọn khi tạo:

- `min_nights`: số đêm lưu trú tối thiểu, số nguyên từ 1 đến 30, mặc định 1. Không nhân số đêm với số phòng.
- `min_subtotal`: tổng tiền phòng tối thiểu của cả đơn trước giảm giá và thuế, số nguyên VND từ 0 đến 1.000.000.000, mặc định 0. Giá trị 0 không yêu cầu mức tiền tối thiểu.
- `stay_start_date`: ngày nhận phòng sớm nhất, định dạng `YYYY-MM-DD` hoặc `null`, mặc định `null` (không giới hạn).
- `stay_end_date`: ngày trả phòng muộn nhất, cùng định dạng hoặc `null`, mặc định `null`. Khách phải trả phòng vào hoặc trước ngày này. Cho phép đặt riêng một mốc; khi có cả hai, ngày trả phải sau ngày nhận.
- `usage_limit`: tổng lượt dùng tối đa, số nguyên từ 1 đến 1.000.000 hoặc `null` để không giới hạn; mã cũ và mã tạo không gửi trường này mặc định `null`. Chuỗi số, boolean, số thực và giá trị ngoài biên bị từ chối. PATCH không gửi trường giữ nguyên giới hạn, gửi `null` để bỏ giới hạn.
- `per_user_limit`: lượt dùng tối đa của mỗi tài khoản với mã này, cùng kiểu, biên và quy tắc `null`/PATCH như `usage_limit`. Hai giới hạn độc lập: có thể chỉ giới hạn mỗi tài khoản, chỉ giới hạn toàn chương trình hoặc dùng cả hai; giới hạn mỗi tài khoản được phép lớn hơn giới hạn toàn chương trình.
- `guest_scope`: nhóm khách được áp mã, chỉ nhận chuỗi `all` (tất cả khách), `new_guests` (khách mới) hoặc `returning_guests` (khách quay lại). Mặc định `all` khi tạo không gửi trường; PATCH không gửi giữ nguyên. Từ chối `null`, chuỗi trống, giá trị khác và sai kiểu.

PATCH giữ nguyên trường không gửi. `min_nights` và `min_subtotal` từ chối `null`, chuỗi số, boolean và số thực; hai trường ngày cho phép `null` để xóa mốc, từ chối chuỗi trống, ngày không tồn tại hoặc khác định dạng chuẩn. Khi sửa riêng một mốc, server kiểm tra với mốc còn lại đang lưu. Migration `0017` thêm điều kiện số; `0018` thêm hai mốc ngày mặc định `null` và ràng buộc thứ tự tại database, giữ nguyên mức giảm và số lượt dùng.

Khung ngày lưu trú độc lập với `start_date`/`end_date` (thời gian được nhập mã theo ngày Việt Nam). Cả kỳ ở phải nằm trong khung: nhận phòng đúng `stay_start_date` và trả phòng đúng `stay_end_date` đều hợp lệ. Ví dụ mã có ngày trả phòng muộn nhất `2030-01-02` cho phép ở từ `2029-12-31` đến `2030-01-02`, nhưng từ chối trả phòng ngày `2030-01-03`, dù ngày nhận phòng vẫn trong khung. Giao diện giải thích từng mốc và để trống khi không giới hạn.

Khi khách áp mã qua `POST /api/holds/{hold_id}/promotion/`, server kiểm tra số đêm từ ngày nhận/trả phòng đã lưu và tiền phòng gốc trong báo giá. Ví dụ hai phòng lưu trú hai đêm vẫn cần mã cho phép hai đêm; tổng tiền trước thuế thấp hơn mức tối thiểu một đồng sẽ bị từ chối, kể cả tổng sau thuế cao hơn. Mã không đủ điều kiện trả `400`, `code: promotion_not_eligible` và lỗi trường `promotion_code`; giá, mã đang dùng, lượt giữ phòng và thời hạn giữ được giữ nguyên. Bỏ mã vẫn được phép.

Điều kiện được kiểm tra lúc áp mã. Nếu đối tác sửa điều kiện sau khi khách đã nhận báo giá giảm, đơn tạo từ báo giá còn hiệu lực vẫn dùng giá đã chấp nhận. Gửi lại cùng yêu cầu đặt phòng không tăng lượt dùng lần nữa.

Nhóm khách được xác định bằng ID tài khoản đăng nhập và lịch sử đơn `completed` tại chính khách sạn của mã. Khách quay lại cần ít nhất một đơn hoàn tất; khách mới chưa có đơn hoàn tất. Đơn đang chờ, đã xác nhận, hủy, không đến hoặc chuyển chỗ không tính là một lần lưu trú hoàn tất. Không suy diễn từ email liên hệ, đơn của tài khoản khác, khách sạn khác hoặc việc đã dùng mã trước đây. Điều kiện này độc lập với hạn mức lượt dùng: một đơn hủy vẫn tính lượt mã nhưng không biến tài khoản thành khách quay lại.

Mỗi lần nhập hoặc áp lại mã đều kiểm tra nhóm khách hiện tại, kể cả khi mã đang được giữ. Không đủ nhóm khách trả `promotion_not_eligible` và giữ nguyên báo giá đang chấp nhận. Nếu lịch sử hoặc nhóm khách của mã thay đổi sau đó, khách vẫn có thể tạo đơn theo báo giá đã được chấp nhận. Giữ lại báo giá đã giải phóng trong thời hạn cũ giữ điều kiện đã chấp nhận nhưng phải xin lại lượt theo cả hai hạn mức; không kéo dài thời hạn. Migration `0021` đặt các mã cũ về `all` và thêm ràng buộc nhóm khách tại database.

Với mã có hạn mức, áp mã thành công giữ một lượt trong thời hạn giữ phòng hiện tại. Một lượt tương ứng một đơn, không nhân số phòng hoặc số đêm. API đối tác trả `usage_count` (đã tạo đơn), `reserved_count` (đang giữ) và `remaining_uses` (còn có thể áp, `null` khi không giới hạn); đây là các trường chỉ đọc. Khi hết lượt khả dụng, áp mã trả `400`, `code: promotion_exhausted` và lỗi `promotion_code`, giữ nguyên giá, mã cũ, phòng và thời hạn. Áp lại cùng mã trên lượt giữ còn hiệu lực không cần lượt thứ hai. Danh sách đối tác có trạng thái và bộ lọc **Hết lượt**.

Bỏ/đổi mã, giải phóng hoặc hết hạn giữ phòng trả lại lượt đang giữ. Tạo đơn chuyển lượt giữ thành lượt đã dùng đúng một lần; gửi lại yêu cầu không tăng thêm, hủy đơn không hoàn lượt. Khóa khách sạn tuần tự hóa việc nhận lượt cuối cùng với áp mã, giữ phòng, tạo đơn và sửa mã. Dùng lại báo giá giảm sau khi đã giải phóng phòng phải xin lượt mới; không được dùng báo giá đã bỏ để vượt hạn mức. Báo giá của mã đã xóa không được giữ phòng lại, còn lượt giữ đã chấp nhận vẫn được đặt đúng giá.

Đối tác có thể hạ giới hạn dưới số đã dùng/đang giữ; hệ thống chặn lượt áp mới và vẫn thực hiện các lượt giữ đã chấp nhận. Vì vậy số đã dùng có thể vượt giới hạn mới sau khi các lượt giữ đó tạo đơn. Xóa rồi tạo lại cùng code là mã mới, không nhận lượt dùng của mã cũ. Migration `0019` thêm giới hạn mặc định `null` cùng ràng buộc database, không thay số lượt đã dùng.

Giới hạn mỗi tài khoản tính từ ID tài khoản đăng nhập, khách sạn và ID nguyên của mã trong giá đã lưu trên đơn, gồm tất cả trạng thái đơn. Đổi email tài khoản/thông tin liên hệ hoặc hủy đơn không hoàn lượt; lịch sử vẫn được tính khi liên kết báo giá đã bị xóa. Tài khoản khác có hạn mức riêng, kể cả dùng cùng email liên hệ. Mã cũ thiếu ID hợp lệ trong snapshot không được suy diễn từ code/email; tài khoản mới có ID mới là một danh tính riêng.

Khi tài khoản dùng đủ lượt và không có lượt giữ đã chấp nhận, áp mã hoặc giữ lại báo giá giảm đã giải phóng trả `400`, `code: promotion_user_limit_reached` cùng lỗi `promotion_code`, không đổi báo giá/lượt giữ. Nếu cả hai hạn mức đều hết, lỗi toàn chương trình `promotion_exhausted` được ưu tiên. Lượt giữ còn hiệu lực vẫn được đặt sau khi hạ một trong hai giới hạn; bỏ mã, giải phóng hoặc hết hạn phải xin lượt mới. Giao diện đối tác hiển thị cấu hình mỗi tài khoản riêng, còn trạng thái **Hết lượt** chỉ thể hiện hạn mức toàn chương trình. Migration `0020` thêm giới hạn mỗi tài khoản mặc định `null` và ràng buộc biên, giữ nguyên dữ liệu cũ.

## Lưu ý khi triển khai bản nâng cấp

- Triển khai frontend và API cùng phiên bản, chạy migration đến `0021` trên staging trước. Có backup trước khi migrate production. Các cột mới bổ sung, không tự chuyển đổi hoặc xóa lịch sử đơn/tiền.
- Xác thực mới dùng session; token JavaScript cũ không được chấp nhận. Người dùng cần đăng nhập lại sau nâng cấp.
- `RoomAvailability.total_rooms=NULL` biểu thị dòng tồn cũ đã trừ booking. Service giữ số còn lại này và chỉ trừ thêm đơn mới/hold, tránh trừ hai lần. Khi đối tác lưu lịch mới, họ xác nhận tổng lượng phòng được cấp; server kiểm tra không thấp hơn phòng đang giữ/đặt.
- Chạy worker `npm run worker` hoặc `python BE/manage.py process_notifications --watch`. Sự kiện được lưu cùng transaction đặt phòng; email lỗi có retry, tối đa 10 lần. Theo dõi các dòng outbox chưa gửi/hết lượt retry. Backend Resend dùng idempotency key để hạn chế email lặp.
- Dùng `BE/.env.production.example`: bắt buộc secret riêng, PostgreSQL, host/origin cụ thể, HTTPS và Resend. Ứng dụng dừng khởi động nếu thiếu các cấu hình này. Chỉ bật `TRUST_PROXY_HEADERS` khi proxy ghi đè header từ client.
- `python BE/manage.py check --deploy` kiểm tra cấu hình triển khai thực. HSTS subdomain/preload là lựa chọn cấu hình riêng, chỉ bật khi toàn bộ phạm vi tên miền tương ứng dùng HTTPS.
- Trên Linux chạy API bằng `gunicorn --chdir BE BE.wsgi:application`; chạy `collectstatic`, cấu hình proxy phục vụ `BE/staticfiles`, HTTPS, backup/restore và giám sát. Kiểm tra `/api/health/` cho tiến trình và `/api/ready/` cho kết nối database.
- Chưa mở online payment, hoàn tiền hoặc payout trước khi hoàn thiện tích hợp nhà cung cấp, sổ giao dịch và đối soát theo roadmap.

## SEO và URL công khai

Cấu hình `SITE_URL` trong môi trường frontend khi build và chạy, ví dụ `https://booking.xloc.id.vn` (mặc định hiện tại). Giá trị phải là origin HTTP(S), không có tài khoản, đường dẫn, query hoặc fragment. Canonical, sitemap và robots dùng cấu hình này, không suy ra từ `Host` của request. Khi kiểm thử bằng origin riêng, truyền cùng `SITE_URL` cho build và Playwright.

`/sitemap.xml` trả chỉ mục XML, trỏ đến `/sitemap-pages.xml` (trang chủ và `/room/`) và các sitemap khách sạn `/sitemap-hotels.xml?shard=N`. Các URL sitemap con ở thư mục gốc, giữ phạm vi áp dụng cho đường dẫn khách sạn. Một shard chứa tối đa 5.000 khách sạn trong khoảng ID `((N-1)*5000, N*5000]`; thêm/xóa hoặc đổi trạng thái duyệt không làm chuyển khách sạn khác sang shard mới. Chỉ mục chỉ liệt kê các khoảng có khách sạn công khai truy cập được, bỏ qua khoảng trống.

`GET /api/seo/hotel-sitemaps/?after_id=0&limit=500` cấp các ID shard, có `next_after_id` để phân trang; cursor của endpoint này là ID shard. `GET /api/seo/hotels/?after_id=0&limit=500&shard=1` cấp `id`, `slug`, `updated_at` trong đúng khoảng; cursor là ID khách sạn. Feed khách sạn không gửi `shard` vẫn giữ hành vi cũ. Triển khai API mới trước hoặc cùng frontend khi nâng cấp. Hai feed dùng chung điều kiện đã duyệt và đường dẫn truy cập đúng; không tải tồn phòng hay dữ liệu chủ sở hữu. Khách sạn cũ thiếu slug bị slug số của khách sạn đã duyệt khác che đường dẫn cần sửa slug trước khi xuất hiện trong sitemap, kể cả hai khách sạn ở hai shard khác nhau.

Sitemap khách sạn dùng thời điểm cập nhật đã lưu trên từng khách sạn. Chỉ mục không tự gán `lastmod` cho sitemap con vì ngày sửa khách sạn không phản ánh đầy đủ việc xóa hoặc đổi thành viên. Request chỉ mục đọc danh sách shard; frontend tải tối đa 5.000 khách sạn để tạo một sitemap con. Ở URL sitemap công khai, tham số shard phải là một số nguyên dương chuẩn, không có số 0 ở đầu hoặc tham số lặp/thừa. Shard sai hoặc đã rỗng trả 404; API lỗi, cursor sai, dữ liệu ngoài khoảng, ngày không hợp lệ hoặc URL trùng/quá dài trả 503 và không xuất XML thiếu. XML có namespace, mã hóa UTF-8 và escape giá trị; giới hạn 50.000 mục cho chỉ mục (gồm sitemap trang tĩnh), 50 MiB cho XML và URL dưới 2.048 ký tự sau mã hóa, theo [Sitemaps protocol](https://www.sitemaps.org/protocol.html).

Các response sitemap đặt `Cache-Control: no-store`. Proxy/CDN phải giữ query `shard` trong khóa cache nếu cấu hình cache riêng. Danh sách được đọc theo cursor ở từng request, không phải một snapshot database xuyên suốt: thay đổi duyệt/xóa giữa lúc crawler đọc chỉ mục và sitemap con có thể khiến một shard rỗng hoặc thiếu mục đến lần đọc kế tiếp. `/robots.txt` tiếp tục trỏ `/sitemap.xml`.

Trang khách sạn dùng tên, mô tả, địa chỉ và ảnh thật trong metadata; các query chọn phòng không đổi canonical. Trang tìm kiếm giữ số trang thực tế, loại tham số tracking khỏi canonical và đặt `noindex, follow` cho bộ lọc, query không nhận diện hoặc trang vượt phạm vi. Trang tài khoản, checkout, kết quả đặt phòng, tra cứu đơn, admin và extranet trả `noindex, nofollow` ngay trong HTML. `/robots.txt` trỏ đúng sitemap, chặn `/api/` và cho phép crawler đọc HTML để nhận chỉ thị `noindex`; việc kiểm soát truy cập vẫn do xác thực và kiểm tra quyền của ứng dụng.

Trang khách sạn còn trả một script JSON-LD `Hotel` và `BreadcrumbList` trong HTML server. Metadata và dữ liệu có cấu trúc dùng chung URL chuẩn và lần tải khách sạn; truy cập bằng ID hoặc thêm query đặt phòng vẫn giữ cùng định danh. Tên, mô tả, địa chỉ, tiện nghi và ảnh lấy từ dữ liệu khách sạn; trường trống được bỏ qua, ảnh chỉ dùng thumbnail HTTP(S) tuyệt đối không chứa thông tin đăng nhập. Điểm tổng hợp chỉ xuất khi số đánh giá là số nguyên dương an toàn và điểm hữu hạn trong thang 1–5. Không suy diễn hạng sao chính thức, giá chào bán, tồn phòng hay thông tin liên hệ từ dữ liệu chưa có.

JSON được mã hóa an toàn trước khi nhúng để nội dung khách sạn không thể đóng thẻ script. Trang 404 và các trang riêng tư không chứa dữ liệu khách sạn này. Kiểm thử cục bộ kiểm tra cấu trúc, dữ liệu và HTML thực; khả năng hiển thị kết quả tìm kiếm nâng cao vẫn cần kiểm tra trên URL đã triển khai bằng công cụ của máy tìm kiếm.
