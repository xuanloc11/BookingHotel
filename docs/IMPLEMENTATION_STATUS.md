# Đợt nâng cấp nền tảng đặt phòng

Triển khai trên `main` sau khi tích hợp 17 commit mới của remote, giữ các model giá theo ngày, chính sách hủy, tra cứu khách vãng lai cũ, invoice và các trạng thái `no_show`/`relocated` đã có.

## Đã triển khai

- **Báo giá từ backend:** kiểm tra ngày thực, số phòng/khách/sức chứa, giá từng đêm; chụp giá, thuế/phí, điều kiện hủy và thông tin đặt cọc. Checkout dùng báo giá này, không tự cộng một tỷ lệ khác.
- **Giữ phòng:** gắn với tài khoản và báo giá, đúng loại phòng/số đêm, thời hạn 10 phút; chỉ chủ sở hữu được sử dụng/giải phóng. Một tài khoản có một lượt checkout đang giữ cho mỗi khách sạn. Gửi lại cùng báo giá không kéo dài thời hạn.
- **Chống tranh chấp:** mọi thay đổi ảnh hưởng tồn dùng khóa dòng khách sạn trong transaction; tạo đơn còn khóa tài khoản để tuần tự hóa idempotency. Đây là lựa chọn cho quy mô pilot, có thể chuyển sang khóa loại phòng/ngày khi cần tăng lưu lượng ghi độc lập.
- **Chống đơn lặp:** key duy nhất theo tài khoản và dấu vân tay nội dung; gửi lại sau mất phản hồi nhận lại đơn cũ, kể cả khi quote đã hết hạn. Checkout lưu yêu cầu đang chờ trong sessionStorage để khôi phục khi tải lại. Nếu storage không ghi được, trang hiện tại vẫn giữ yêu cầu trong bộ nhớ và chỉ cho thử lại đúng yêu cầu chưa rõ kết quả, kể cả khi giữ phòng hết hạn. Nạp ngôn ngữ không dựng lại checkout hoặc khởi tạo lại yêu cầu.
- **Tồn phòng tương thích dữ liệu cũ:** tiếp tục dùng `RoomAvailability`. Dòng cũ `total_rooms=NULL` giữ ý nghĩa số phòng còn lại; dòng mới có tổng lượng cấp và số khóa bán. Không tự ghi đè số liệu cũ hoặc trừ cùng booking hai lần.
- **Extranet:** thêm lịch chỉnh giá/lượng phòng/khóa bán từng ngày trong trang quản lý loại phòng; server chặn hạ tồn xuống dưới lượng đang giữ/đặt. Chặn xóa loại phòng có lịch sử.
- **Tìm kiếm và phân trang:** backend lọc giá/sao/đánh giá, sắp xếp ổn định và trả tổng số kết quả; khi chọn ngày, kiểm tra tồn trước khi phân trang. Frontend giữ bộ lọc trên liên kết chuyển trang và đặt lại trang khi đổi bộ lọc. Tìm địa điểm/tiện nghi chuẩn hóa Unicode NFC và casefold nhất quán giữa SQLite/PostgreSQL; phần đối chiếu văn bản hiện xử lý bằng Python sau bộ lọc số tại database.
- **Quản lý khuyến mãi:** đối tác xem, tạo, sửa, tạm dừng/kích hoạt lại, xóa và lọc mã qua API thật; server kiểm tra mã, mức giảm và khoảng ngày, giới hạn quyền theo khách sạn và bảo vệ mã trùng bằng ràng buộc database. `PATCH /api/vendor/promotions/<id>/` cập nhật một phần các trường cho phép dưới khóa khách sạn, giữ nguyên số lượt dùng và thời điểm tạo. Giao diện điền sẵn biểu mẫu sửa, giữ bản nháp khi lỗi, hiển thị lỗi theo trường, bỏ phản hồi tải cũ và khóa thao tác đang gửi. Thời hạn hiển thị theo ngày Việt Nam; sửa/tạm dừng chỉ ảnh hưởng lần nhập mã sau, báo giá đã phát hành và đơn cũ giữ snapshot. Lượt dùng tăng đúng một lần khi tạo đơn thành công, kể cả đơn hủy về sau; gửi lại cùng idempotency key không tăng lần nữa.
- **Áp mã tại checkout:** một mã cho mỗi đơn, theo phần trăm hoặc số tiền VND, giảm trên tiền phòng trước thuế và tối đa bằng tiền phòng. Server xác minh mã thuộc khách sạn, đang bật và còn hạn theo ngày đặt tại Việt Nam; làm tròn tiền giảm/thuế đến đồng bằng `ROUND_HALF_UP`. Đổi/bỏ mã luôn tính lại từ giá phòng gốc, tạo báo giá bất biến mới và giữ nguyên lượt giữ phòng cùng thời hạn. Đơn, trang kết quả và hóa đơn dùng số tiền cùng thông tin mã đã chụp trong báo giá, kể cả khi đối tác xóa mã sau đó.
- **Khôi phục báo giá:** `GET /api/holds/<hold_id>/` trả báo giá hiện tại thuộc người dùng; `POST /api/holds/<hold_id>/promotion/` nhận `quote_id` kỳ vọng và `promotion_code` (chuỗi trống để bỏ mã). Thao tác áp mã/đặt phòng cùng khóa tài khoản rồi khách sạn. Tab có báo giá cũ bị từ chối; frontend đồng bộ lại cùng hold và yêu cầu khách xác nhận lại giá. Khi mất phản hồi và chưa đồng bộ được, giao diện khóa gửi đơn để tránh dùng giá cũ.
- **Extranet trên điện thoại:** menu dạng ngăn kéo, nền phủ, đóng bằng Escape, giữ focus trong menu và trả focus về nút mở; nội dung nền tạm ngừng tương tác khi menu mở. Bảng cuộn trong vùng riêng để không kéo ngang toàn trang.
- **Trạng thái:** khách/vendor/admin dùng chung quy tắc chuyển, lịch sử người thao tác và email; đơn đã hủy/hoàn tất không được khôi phục tùy ý. Hủy giải phóng tồn; không hoàn tất trước ngày trả phòng.
- **Xác thực:** session cookie HttpOnly; CSRF cho thao tác thay đổi; token trong JavaScript không được chấp nhận; kiểm tra mật khẩu, giới hạn đăng nhập/reset qua database và thu hồi phiên khi đổi mật khẩu. Đổi email phải xác nhận ở địa chỉ mới.
- **Thông báo:** outbox lưu cùng transaction; worker gửi sau commit, có retry/backoff và idempotency key của Resend. Lỗi nhà cung cấp không rollback đơn hoặc giữ khóa tồn khi gửi mạng.
- **Thông tin hiển thị:** API giữ VND và mã trạng thái ổn định; trang kết quả tải đơn có kiểm tra quyền, không tin nội dung URL. Phân biệt yêu cầu đang chờ với khách sạn đã xác nhận.
- **Đánh giá sau lưu trú:** khách chỉ được đánh giá đơn của mình sau trạng thái `completed`, mỗi đơn một lần; điểm trung bình và số lượt đánh giá của khách sạn được cập nhật nguyên tử. Hồ sơ hiển thị form đánh giá và phản hồi của khách sạn.
- **Tài chính pilot:** chỉ thanh toán tại khách sạn; chặn online/payout phía server, ẩn nút chi trả và không tạo số dư rút từ giá trị đơn chưa thu hộ. Giữ lịch sử giao dịch/yêu cầu cũ để tra cứu.
- **Vận hành phát triển:** dependency/runtime, script Windows/Linux, settings test độc lập, môi trường production kiểm tra thiếu cấu hình, command demo và CI có PostgreSQL/Playwright.

## Kiểm tra và cách tái hiện

Các lệnh trong README là chuẩn kiểm tra. Bộ backend bao phủ dữ liệu đầu vào, giá chụp lại, quyền sở hữu, CSRF, email, thay email, reset mật khẩu, hủy/trạng thái, đánh giá sau lưu trú, dữ liệu tồn cũ và thao tác đối tác/admin. Hai test PostgreSQL chạy 20 thread tranh phòng cuối và 20 lần gửi cùng key.

Playwright kiểm tra đăng nhập, checkout, mất phản hồi sau khi server đã tạo đơn, gửi lại đúng nội dung/key, khôi phục sau khi tải lại trang, đối tác xác nhận đơn, đọc trạng thái, hủy và giao diện ở 320/375/414/768/1024/1280/1440px. Test cần API và database demo riêng, đồng thời tự hủy đơn/giải phóng lượt giữ do test tạo. CI chạy trình duyệt trên bản `next build` qua `E2E_SERVER_MODE=production`; mặc định cục bộ dùng dev server.

Lint có baseline theo file cho các lỗi `no-explicit-any` thừa kế, không thêm baseline cho code mới. Giữ các quy tắc ở mức error; lỗi tăng thêm làm CI thất bại. Next.js build bỏ bước lint tích hợp để dùng cổng lint CLI riêng hỗ trợ baseline trong CI.

Kiểm tra cục bộ đợt tìm kiếm/khuyến mãi ngày 04/12/2026: 45 test backend, trong đó 2 test đồng thời dành riêng cho PostgreSQL được bỏ qua trên SQLite; 2 test Playwright khuyến mãi qua trên production build, bao phủ phản hồi GET cũ đến sau khi tạo và tạo/xóa chồng nhau. TypeScript, production build và lint đều qua; lint còn 34 cảnh báo kế thừa. Giao diện extranet được kiểm tra ở 320/375/414/768/991/992/1024/1280/1440px, cùng thao tác Tab/Shift+Tab/Escape trong menu.

Kiểm tra cục bộ đợt áp mã checkout ngày 04/12/2026: 60 test backend (58 qua, 2 test PostgreSQL bỏ qua trên SQLite), không có migration mới. Đã xác minh 17 kịch bản Playwright trên production build: 16 qua trong lượt toàn bộ; bài đối tác xác nhận đơn qua khi chạy lại riêng sau khi sửa selector cho nút có biểu tượng. Kịch bản mới bao phủ áp/bỏ mã, mã sai, mất phản hồi/đồng bộ thất bại, báo giá thay đổi ở tab khác, khôi phục qua reload và giữ nguyên idempotency key khi storage lỗi hoặc hold hết hạn. TypeScript, kiểm tra cú pháp 57 file Python, production build và lint qua; lint vẫn có 34 cảnh báo kế thừa. Checkout được kiểm tra ở 320/375/414/768/1024/1280/1440px, gồm sửa tràn ngang do hiệu ứng chữ tiêu đề và xem ảnh ở 375/1440px. Browser test dùng database demo SQLite tạm riêng, server một luồng; kiểm tra tranh chấp PostgreSQL vẫn cần CI/staging.

Kiểm tra cục bộ đợt sửa/tạm dừng khuyến mãi ngày 04/12/2026: 76 test backend (74 qua, 2 test PostgreSQL bỏ qua trên SQLite), không có migration mới. Cả 25 kịch bản Playwright qua trên production build, gồm 8 bài quản lý khuyến mãi mới: điền sẵn/lưu/hủy sửa, giữ số lượt dùng từ server, lỗi theo trường và bản nháp, khóa thao tác đang gửi, tạm dừng/kích hoạt không đổi trạng thái trước phản hồi, GET cũ đến trễ và tạo thất bại trong lúc tải danh sách. Báo giá cũ vẫn tạo đơn đúng giá sau sửa/tạm dừng/xóa mã; tạo mã mới trùng code sau khi xóa không nhận lượt dùng của báo giá cũ. TypeScript, production build và lint qua; lint còn 34 cảnh báo kế thừa. Giao diện quản lý được kiểm tra ở 320/375/414/768/1024/1280/1440px, nút thao tác tối thiểu 44px và bảng cuộn trong vùng riêng. OpenCode tham gia rà soát các tình huống biên. Browser test chạy với database demo SQLite tạm riêng.

## Việc cần làm khi đưa lên môi trường dùng thật

1. Chạy migration đến `0016` trên staging, kiểm tra số liệu tồn/đơn cũ và backup trước production; triển khai frontend/API cùng phiên bản. Trước migration `0016`, xử lý mã khuyến mãi trùng `(hotel, code)` nếu có trong dữ liệu cũ. Người dùng đăng nhập lại bằng session.
2. Chốt mức phí, chính sách đặt cọc/hủy và lượng phòng cấp cho nền tảng với từng khách sạn. Các trường đặt cọc mô tả thỏa thuận với khách sạn, không phải bằng chứng nền tảng đã thu tiền.
3. Cấu hình HTTPS, host/origin, Resend, worker liên tục và theo dõi outbox hết retry. Khả năng gửi email thật còn phụ thuộc API key/domain của đơn vị vận hành.
4. Xác minh backup/restore, cảnh báo, thời gian hỗ trợ và phản hồi khách sạn trên hạ tầng dự định sử dụng. Các cấu hình/routine này chưa được áp dụng lên máy chủ bên ngoài bởi đợt thay đổi này.
5. Chạy pilot có kiểm soát, kiểm tra lượng phòng bị thay đổi bởi lễ tân/kênh bán khác. Chưa có PMS/channel manager để tự đồng bộ tồn ngoài nền tảng.

## Phần tiếp theo của roadmap

- Cổng thanh toán và webhook, hoàn tiền, sổ giao dịch/đối soát, chi trả có chứng từ.
- Chiến dịch khuyến mãi nâng cao (hạn mức/lượt dùng, điều kiện lưu trú), giá nâng cao, SEO/sitemap và tối ưu đối chiếu Unicode tại database khi dữ liệu tăng.
- Nhiều nhân viên/cơ sở mỗi đối tác, quy trình phản hồi có thời hạn, giám sát/SLO và diễn tập phục hồi trên hạ tầng thật.
- Chuẩn hóa ngày legacy thành DateField sau khi có báo cáo chất lượng dữ liệu và kế hoạch migration phù hợp.

Đây là mốc hoàn thiện lõi và môi trường kiểm tra để tiến tới pilot; chưa phải xác nhận toàn bộ điều kiện phát hành thương mại trong kế hoạch 12–14 tuần.
