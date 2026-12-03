import Link from "next/link";
import HotelCard from "./HotelCard";
import type { Hotel, HotelPagination } from "@/types/hotel";
import type { PageSearchParams } from "@/lib/hotelSearchParams";

interface HotelResultsProps {
  hotels: Hotel[];
  pagination?: HotelPagination;
  searchParams: PageSearchParams;
}

function pageHref(searchParams: PageSearchParams, page: number): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (Array.isArray(value)) {
      value.forEach((item) => params.append(key, item));
    } else if (value !== undefined) {
      params.append(key, value);
    }
  }
  params.set("page", String(page));
  return `/room?${params.toString()}`;
}

export default function HotelResults({ hotels, pagination, searchParams }: HotelResultsProps) {
  const resultCount = pagination?.total ?? hotels.length;

  return (
    <section className='tw-pt-8 tw-pb-24 bg_gray_1'>
      <div className='container'>
        <div className='d-flex justify-content-between align-items-end flex-wrap row-gap-3 tw-mb-10'>
          <div>
            <h2 className='section-title fw-normal tw-mb-3'>
              Khách sạn hiện có
            </h2>
            <p className='mb-0'>Tìm thấy {resultCount} chỗ nghỉ phù hợp với tìm kiếm của bạn.</p>
          </div>
        </div>

        {hotels.length === 0 ? (
          <div className='bg-white tw-rounded-lg tw-p-10 text-center'>
            <h3 className='tw-text-8 fw-normal tw-mb-3'>Không tìm thấy khách sạn</h3>
            <p className='mb-0'>
              Vui lòng điều chỉnh ngày, ngân sách, vị trí hoặc tiện nghi và thử lại.
            </p>
          </div>
        ) : (
          <div className='row'>
            {hotels.map((hotel) => (
              <div className='col-xl-4 col-lg-6 col-md-6' key={hotel.id}>
                <HotelCard hotel={hotel} />
              </div>
            ))}
          </div>
        )}

        {pagination && pagination.total_pages > 1 ? (
          <nav
            aria-label='Phân trang kết quả khách sạn'
            className='bg-white tw-rounded-xl tw-p-4 tw-mt-6 d-flex flex-column flex-sm-row align-items-stretch align-items-sm-center justify-content-between row-gap-3'
          >
            <span className='text-heading text-center text-sm-start' aria-live='polite'>
              Trang {pagination.page} / {pagination.total_pages}
            </span>
            <div className='d-flex justify-content-center tw-gap-3'>
              {pagination.page > 1 ? (
                <Link className='btn btn-outline-secondary tw-px-5 tw-py-3' href={pageHref(searchParams, pagination.page - 1)}>
                  Trước
                </Link>
              ) : (
                <span className='btn btn-outline-secondary disabled tw-px-5 tw-py-3' aria-disabled='true'>
                  Trước
                </span>
              )}
              {pagination.page < pagination.total_pages ? (
                <Link className='btn btn-outline-secondary tw-px-5 tw-py-3' href={pageHref(searchParams, pagination.page + 1)}>
                  Sau
                </Link>
              ) : (
                <span className='btn btn-outline-secondary disabled tw-px-5 tw-py-3' aria-disabled='true'>
                  Sau
                </span>
              )}
            </div>
          </nav>
        ) : null}
      </div>
    </section>
  );
}
