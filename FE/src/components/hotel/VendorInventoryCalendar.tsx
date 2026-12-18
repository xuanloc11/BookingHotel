"use client";

import { useEffect, useRef, useState } from "react";
import { fetchBackendJson } from "@/lib/api/backend";
import { validateBulkPriceResult, vietnamInventoryToday, type VendorBulkPriceInput } from "@/lib/vendorInventory";
import VendorBulkPriceForm from "@/components/hotel/VendorBulkPriceForm";

interface InventoryDay {
  date: string;
  total_rooms: number;
  blocked_rooms: number;
  occupied_rooms: number;
  available_rooms: number;
  nightly_rate: number;
}
type RoomOption = { id: number; name: string; price: number };

export default function VendorInventoryCalendar({ rooms }: { rooms: RoomOption[] }) {
  const [selectedId, setSelectedId] = useState(rooms[0]?.id || 0);
  const [start, setStart] = useState(vietnamInventoryToday);
  const [calendar, setCalendar] = useState<Record<number, InventoryDay[]>>({});
  const [loadedStart, setLoadedStart] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showBulkPrices, setShowBulkPrices] = useState(false);
  const mutationInFlight = useRef(false);
  const mutationEpoch = useRef(0);
  const loadSequence = useRef(0);
  const loadInFlight = useRef(true);
  const currentStart = useRef(start);
  const selectedRoom = rooms.find(room => room.id === selectedId);
  const currentRangeLoaded = loadedStart === start;

  useEffect(() => {
    let active = true;
    const sequence = ++loadSequence.current;
    const epoch = mutationEpoch.current;
    const startedDuringMutation = mutationInFlight.current;
    const isCurrentLoad = () => active && sequence === loadSequence.current && start === currentStart.current;
    const canApplyLoad = () => isCurrentLoad() && !startedDuringMutation &&
      !mutationInFlight.current && epoch === mutationEpoch.current;
    loadInFlight.current = true;
    setLoading(true);
    setError(null);
    const query = new URLSearchParams({ start, days: "14" });
    fetchBackendJson<{ rooms: Record<number, InventoryDay[]> }>(`/vendor/inventory/?${query}`)
      .then(data => {
        if (!canApplyLoad()) return;
        setCalendar(previous => canApplyLoad() ? data.rooms : previous);
        setLoadedStart(previous => canApplyLoad() ? start : previous);
      })
      .catch(error => { if (canApplyLoad()) setError(previous => canApplyLoad()
        ? error instanceof Error ? error.message : "Không tải được lịch phòng." : previous); })
      .finally(() => {
        // Even a load invalidated by a save must release its own loading state.
        if (isCurrentLoad()) { loadInFlight.current = false; setLoading(false); }
      });
    return () => { active = false; };
  }, [start]);

  const edit = (day: string, field: "total_rooms" | "blocked_rooms" | "nightly_rate", value: string) => {
    if (mutationInFlight.current) return;
    setCalendar(previous => ({ ...previous, [selectedId]: previous[selectedId].map(item => item.date === day ? { ...item, [field]: Number(value) } : item) }));
  };
  const submit = async (day: InventoryDay) => {
    if (mutationInFlight.current || loadInFlight.current || loading || loadedStart !== currentStart.current) return;
    mutationInFlight.current = true;
    mutationEpoch.current += 1;
    setSaving(day.date);
    setFeedback(null);
    setError(null);
    const roomId = selectedId;
    try {
      const updated = await fetchBackendJson<InventoryDay>("/vendor/inventory/", { method: "PUT", body: {
        room_type_id: roomId, date: day.date, total_rooms: day.total_rooms, blocked_rooms: day.blocked_rooms, nightly_rate: day.nightly_rate,
      } });
      setCalendar(previous => ({ ...previous, [roomId]: previous[roomId].map(item => item.date === day.date ? updated : item) }));
      setFeedback(`Đã cập nhật ngày ${day.date}.`);
    } catch (error) { setError(error instanceof Error ? error.message : "Không lưu được lịch phòng."); }
    finally { mutationEpoch.current += 1; mutationInFlight.current = false; setSaving(null); }
  };

  const submitBulkPrices = async (input: VendorBulkPriceInput): Promise<boolean> => {
    if (mutationInFlight.current || loadInFlight.current || loading || loadedStart !== currentStart.current) return false;
    if (input.room_type_id !== selectedId || !selectedRoom) throw new Error("Chọn lại loại phòng cần đặt giá.");
    mutationInFlight.current = true;
    mutationEpoch.current += 1;
    setSaving("bulk");
    setFeedback(null);
    setError(null);
    try {
      const response = await fetchBackendJson<unknown>("/vendor/inventory/prices/", { method: "PUT", body: input });
      const updated = validateBulkPriceResult(response, input);
      const updatedDates = new Set(updated.updated_dates);
      setCalendar(previous => ({ ...previous, [updated.room_type_id]: (previous[updated.room_type_id] || []).map(day =>
        updatedDates.has(day.date) ? { ...day, nightly_rate: updated.nightly_rate } : day) }));
      setFeedback(`Đã cập nhật giá cho ${updated.updated_days} ngày.`);
      return true;
    } finally {
      mutationEpoch.current += 1;
      mutationInFlight.current = false;
      setSaving(null);
    }
  };

  return <section className="card border-0 shadow-sm mb-4" aria-labelledby="inventory-title">
    <div className="card-body p-3 p-md-4">
      <h4 id="inventory-title" className="fw-bold mb-2">Lịch giá và số phòng</h4>
      <p className="text-muted">Nhập lượng phòng dành cho BookingHotel theo từng ngày. Phòng đang giữ và đã đặt được tính vào lượng này.</p>
      <div className="row g-3 mb-3">
        <div className="col-md-6"><label className="form-label" htmlFor="inventory-room">Loại phòng</label>
          <select id="inventory-room" className="form-select py-2" style={{ minHeight: "2.75rem" }} value={selectedId} onChange={event => {
            if (mutationInFlight.current) return;
            setSelectedId(Number(event.target.value)); setFeedback(null); setError(null);
          }} disabled={!!saving}>
            {rooms.map(room => <option value={room.id} key={room.id}>{room.name}</option>)}
          </select></div>
        <div className="col-md-6"><label className="form-label" htmlFor="inventory-start">Xem 14 ngày từ</label>
          <input id="inventory-start" type="date" className="form-control py-2" style={{ minHeight: "2.75rem" }} value={start} onChange={event => {
            const nextStart = event.target.value;
            if (mutationInFlight.current || !nextStart || nextStart === currentStart.current) return;
            // Invalidate before React renders the next range or runs its effect.
            currentStart.current = nextStart;
            loadSequence.current += 1;
            loadInFlight.current = true;
            setLoading(true);
            setStart(nextStart);
            setFeedback(null);
            setError(null);
          }} disabled={!!saving} /></div>
      </div>
      <button className="btn btn-outline-primary py-2 mb-3" style={{ minHeight: "2.75rem" }} type="button"
        disabled={!!saving || loading || !currentRangeLoaded || !selectedRoom} aria-expanded={showBulkPrices} aria-controls="inventory-bulk-prices"
        onClick={() => { if (!mutationInFlight.current) setShowBulkPrices(current => !current); }}>Đặt giá hàng loạt</button>
      {showBulkPrices && selectedRoom && currentRangeLoaded && !loading && <VendorBulkPriceForm key={`${selectedId}:${start}`} room={selectedRoom}
        calendarStart={start} initialRate={calendar[selectedId]?.[0]?.nightly_rate} disabled={!!saving || loading} pending={saving === "bulk"}
        onCancel={() => { if (!mutationInFlight.current) setShowBulkPrices(false); }} onSubmit={submitBulkPrices} />}
      {error && <p className="alert alert-danger" role="alert">{error}</p>}
      {feedback && <p className="alert alert-success" role="status">{feedback}</p>}
      {loading ? <p role="status">Đang tải lịch phòng…</p> : <div className="table-responsive" tabIndex={0} role="region" aria-label="Lịch giá và tồn phòng, có thể cuộn ngang">
        <table className="table align-middle mb-0"><thead><tr>
          <th scope="col">Ngày</th><th scope="col">Lượng phòng</th><th scope="col">Khóa bán</th><th scope="col">Đang giữ / đặt</th><th scope="col">Còn trống</th><th scope="col">Giá / đêm (VND)</th><th scope="col">Lưu</th>
        </tr></thead><tbody>
          {(currentRangeLoaded ? calendar[selectedId] || [] : []).map(day => <tr key={day.date}>
            <th scope="row" className="text-nowrap">{day.date}</th>
            {(["total_rooms", "blocked_rooms"] as const).map(field => <td key={field}><input className="form-control py-2" style={{ minWidth: "5rem", minHeight: "2.75rem" }} aria-label={`${field === "total_rooms" ? "Lượng phòng" : "Khóa bán"} ${day.date}`} type="number" min={0} max={10000} value={day[field]} onChange={event => edit(day.date, field, event.target.value)} disabled={!!saving} /></td>)}
            <td>{day.occupied_rooms}</td><td>{day.available_rooms}</td>
            <td><input className="form-control py-2" style={{ minWidth: "8rem", minHeight: "2.75rem" }} aria-label={`Giá ${day.date}`} type="number" min={1} value={day.nightly_rate} onChange={event => edit(day.date, "nightly_rate", event.target.value)} disabled={!!saving} /></td>
            <td><button className="btn btn-primary py-2" style={{ minHeight: "2.75rem" }} type="button" onClick={() => submit(day)} disabled={!!saving} aria-label={`Lưu ngày ${day.date}`}>{saving === day.date ? "Đang lưu…" : "Lưu"}</button></td>
          </tr>)}
        </tbody></table>
      </div>}
    </div>
  </section>;
}
