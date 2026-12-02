import React, { useState, useMemo, useRef, useImperativeHandle, forwardRef } from 'react';
import { useData } from '../../context/DataContext';
import { Pagination } from '../Pagination';
import { AlertCircle, Receipt, Plus, ChevronDown } from 'lucide-react';

export interface PendingInvoiceListHandle {
  exportCsv: () => void;
  printPdf: () => void;
  focusSearch: () => void;
}

interface Props {
  onBillOrder: (orderIds: string[], patientId: string, appointmentId?: string) => void;
}

export const PendingInvoiceList = forwardRef<PendingInvoiceListHandle, Props>(({ onBillOrder }, ref) => {
  const { serviceOrders, patients, appointments, employees, departments, formatCurrency } = useData();
  const mrInputRef = useRef<HTMLInputElement>(null);

  const [filters, setFilters] = useState({
    mrNo: '',
    fromDate: new Date().toISOString().split('T')[0],
    toDate: new Date().toISOString().split('T')[0],
    visitType: '',
    consultant: '',
    department: '',
  });
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string[]>([]);
  const ITEMS = 10;

  const pending = useMemo(() => serviceOrders.filter(order => {
    if (order.billingStatus !== 'Pending' || order.status === 'Cancelled') return false;
    const apt = appointments.find(a => a.id === order.appointmentId);
    const patient = patients.find(p => p.id === apt?.patientId);
    const doctor = employees.find(e => e.id === order.orderingDoctorId);
    const dept = departments.find(d => d.id === (doctor?.departmentId || apt?.departmentId));

    if (filters.mrNo) {
      const q = filters.mrNo.toLowerCase();
      const fullName = patient ? `${patient.firstName} ${patient.lastName}`.toLowerCase() : '';
      const mrMatch = patient?.id?.toLowerCase().includes(q);
      if (!mrMatch && !fullName.includes(q)) return false;
    }
    if (filters.consultant) {
      const docName = doctor ? `${doctor.firstName} ${doctor.lastName}`.toLowerCase() : '';
      if (!docName.includes(filters.consultant.toLowerCase())) return false;
    }
    if (filters.department && !dept?.name?.toLowerCase().includes(filters.department.toLowerCase())) return false;
    if (filters.visitType && apt?.visitType !== filters.visitType) return false;

    const oDate = order.orderDate
      ? new Date(order.orderDate).toLocaleDateString('en-CA')
      : '';
    if (filters.fromDate && oDate < filters.fromDate) return false;
    if (filters.toDate && oDate > filters.toDate) return false;
    return true;
  }), [serviceOrders, patients, appointments, employees, departments, filters]);

  const paginated = pending.slice((page - 1) * ITEMS, page * ITEMS);

  const toggleSelect = (id: string) =>
    setSelected(prev => prev.includes(id) ? prev.filter(s => s !== id) : [...prev, id]);

  const handleBillSelected = () => {
    if (selected.length === 0) return;
    const firstOrder = serviceOrders.find(o => o.id === selected[0]);
    const apt = appointments.find(a => a.id === firstOrder?.appointmentId);
    onBillOrder(selected, apt?.patientId || '', firstOrder?.appointmentId);
    setSelected([]);
  };

  const setFilter = (k: string, v: string) => {
    setFilters(f => ({ ...f, [k]: v }));
    setPage(1);
  };

  useImperativeHandle(ref, () => ({
    exportCsv: () => {
      const headers = ['MRNO', 'Patient Name', 'Encounter Date', 'Visit No', 'Consultant', 'Department', 'Service Approval', 'Sponsor', 'Order No', 'Service', 'Amount'];
      const csvRows = [headers.join(',')];
      pending.forEach(order => {
        const apt = appointments.find(a => a.id === order.appointmentId);
        const patient = patients.find(p => p.id === apt?.patientId);
        const doctor = employees.find(e => e.id === order.orderingDoctorId);
        const dept = departments.find(d => d.id === (doctor?.departmentId || apt?.departmentId));
        const patientName = patient ? `${patient.firstName} ${patient.lastName}` : 'Walk-in';
        const mrNo = patient?.id?.slice(-8).toUpperCase() || '-';
        const dt = order.orderDate ? new Date(order.orderDate) : null;
        const encDate = dt ? `${dt.toLocaleDateString('en-GB')} ${dt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : '-';
        const visitNo = apt?.visitType === 'Follow-up' ? 'OP-FU' : 'OP-001';
        const consultant = doctor ? `${doctor.firstName} ${doctor.lastName}` : '-';
        const sponsor = patient?.sponsorName || 'CASH (C001)';
        const orderNo = order.id ? `ORD-${order.id.slice(-6).toUpperCase()}` : '-';
        csvRows.push([
          `"${mrNo}"`, `"${patientName}"`, `"${encDate}"`, `"${visitNo}"`,
          `"${consultant}"`, `"${dept?.name || '-'}"`, `"None"`, `"${sponsor}"`,
          `"${orderNo}"`, `"${order.serviceName}"`, `"${order.totalPrice || 0}"`
        ].join(','));
      });
      const blob = new Blob([csvRows.join('\n')], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Pending_Invoices_${filters.fromDate}_to_${filters.toDate}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    },
    printPdf: () => {
      window.print();
    },
    focusSearch: () => {
      mrInputRef.current?.focus();
    },
  }));

  return (
    <div className="space-y-4 animate-in fade-in duration-300">
      {/* Filter Bar */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          {/* MR No */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">MR No:</label>
            <input
              ref={mrInputRef}
              type="text"
              placeholder="Search MRN / Name..."
              className="w-full h-9 border border-slate-300 rounded-lg px-3 text-xs text-slate-700 bg-white outline-none focus:ring-2 focus:ring-[#0073d1]/30 focus:border-[#0073d1] transition-all"
              value={filters.mrNo}
              onChange={e => setFilter('mrNo', e.target.value)}
            />
          </div>

          {/* From Date */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">From Date:</label>
            <input
              type="date"
              className="w-full h-9 border border-slate-300 rounded-lg px-3 text-xs text-slate-700 bg-white outline-none focus:ring-2 focus:ring-[#0073d1]/30 focus:border-[#0073d1] transition-all"
              value={filters.fromDate}
              onChange={e => setFilter('fromDate', e.target.value)}
            />
          </div>

          {/* To Date */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">To Date:</label>
            <input
              type="date"
              className="w-full h-9 border border-slate-300 rounded-lg px-3 text-xs text-slate-700 bg-white outline-none focus:ring-2 focus:ring-[#0073d1]/30 focus:border-[#0073d1] transition-all"
              value={filters.toDate}
              onChange={e => setFilter('toDate', e.target.value)}
            />
          </div>

          {/* Visit Type */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">Visit Type:</label>
            <div className="relative">
              <select
                className="w-full h-9 appearance-none border border-slate-300 rounded-lg pl-3 pr-8 text-xs text-slate-700 bg-white outline-none focus:ring-2 focus:ring-[#0073d1]/30 focus:border-[#0073d1] transition-all"
                value={filters.visitType}
                onChange={e => setFilter('visitType', e.target.value)}
              >
                <option value="">-- Select --</option>
                <option value="New Visit">New Visit</option>
                <option value="Follow-up">Follow-up</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          {/* Consultant */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">Consultant:</label>
            <input
              type="text"
              placeholder="Doctor name..."
              className="w-full h-9 border border-slate-300 rounded-lg px-3 text-xs text-slate-700 bg-white outline-none focus:ring-2 focus:ring-[#0073d1]/30 focus:border-[#0073d1] transition-all"
              value={filters.consultant}
              onChange={e => setFilter('consultant', e.target.value)}
            />
          </div>

          {/* Department */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">Department:</label>
            <input
              type="text"
              placeholder="Department..."
              className="w-full h-9 border border-slate-300 rounded-lg px-3 text-xs text-slate-700 bg-white outline-none focus:ring-2 focus:ring-[#0073d1]/30 focus:border-[#0073d1] transition-all"
              value={filters.department}
              onChange={e => setFilter('department', e.target.value)}
            />
          </div>
        </div>

        {/* Batch selection bar (only visible when rows are checked) */}
        {selected.length > 0 && (
          <div className="mt-3 pt-3 border-t border-slate-200 flex items-center justify-between">
            <span className="text-xs font-medium text-slate-600">
              {selected.length} pending order{selected.length > 1 ? 's' : ''} selected
            </span>
            <button
              id="btn-bill-selected"
              onClick={handleBillSelected}
              className="bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-semibold shadow-sm transition-all cursor-pointer"
            >
              <Receipt className="w-3.5 h-3.5" />
              Bill {selected.length} Selected
            </button>
          </div>
        )}
      </div>

      {/* Table */}
      <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-slate-100/90 text-slate-600 border-b border-slate-200">
              <tr className="text-[11px] font-bold uppercase tracking-wider">
                <th className="pl-4 pr-2 py-3.5 w-8">
                  <input
                    type="checkbox"
                    checked={selected.length === paginated.length && paginated.length > 0}
                    onChange={() =>
                      selected.length === paginated.length
                        ? setSelected([])
                        : setSelected(paginated.map(o => o.id))
                    }
                    className="rounded border-slate-300 text-[#0073d1] focus:ring-[#0073d1]"
                  />
                </th>
                <th className="px-3 py-3.5">MRNO</th>
                <th className="px-3 py-3.5">ENCOUNTER DATE</th>
                <th className="px-3 py-3.5">VISIT NO</th>
                <th className="px-3 py-3.5">CONSULTANT</th>
                <th className="px-3 py-3.5">DEPARTMENT</th>
                <th className="px-3 py-3.5">SERVICE APPROVAL</th>
                <th className="px-3 py-3.5">SPONSOR</th>
                <th className="px-3 py-3.5">ORDER NO</th>
                <th className="px-4 py-3.5">ACTION</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-xs text-slate-700">
              {pending.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-6 py-16 text-center">
                    <AlertCircle className="w-10 h-10 mx-auto mb-3 text-slate-200" />
                    <p className="text-slate-500 font-medium text-sm">No pending orders</p>
                    <p className="text-slate-400 text-xs mt-1">All service orders for the selected criteria have been billed</p>
                  </td>
                </tr>
              ) : paginated.map(order => {
                const apt = appointments.find(a => a.id === order.appointmentId);
                const patient = patients.find(p => p.id === apt?.patientId);
                const doctor = employees.find(e => e.id === order.orderingDoctorId);
                const dept = departments.find(d => d.id === (doctor?.departmentId || apt?.departmentId));
                const patientName = patient ? `${patient.firstName} ${patient.lastName}` : 'Walk-in';
                const mrNo = patient?.id?.slice(-8).toUpperCase() || '—';
                const encDt = order.orderDate ? new Date(order.orderDate) : null;
                const formattedDate = encDt
                  ? `${encDt.toLocaleDateString('en-GB')} ${encDt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
                  : '—';
                const visitNo = apt?.visitType === 'Follow-up' ? 'OP-FU' : 'OP-001';
                const consultant = doctor ? `${doctor.firstName} ${doctor.lastName}` : '—';
                const sponsor = patient?.sponsorName || 'CASH (C001)';
                const orderNo = order.id ? `ORD-${order.id.slice(-6).toUpperCase()}` : '—';

                return (
                  <tr
                    key={order.id}
                    className={`hover:bg-blue-50/40 transition-colors ${selected.includes(order.id) ? 'bg-blue-50/60' : ''}`}
                  >
                    <td className="pl-4 pr-2 py-3.5 align-middle">
                      <input
                        type="checkbox"
                        checked={selected.includes(order.id)}
                        onChange={() => toggleSelect(order.id)}
                        className="rounded border-slate-300 text-[#0073d1] focus:ring-[#0073d1]"
                      />
                    </td>
                    <td className="px-3 py-3.5 align-middle">
                      <div className="font-bold text-slate-800 tracking-tight">{mrNo}</div>
                      <div className="text-[11px] text-slate-400 mt-0.5 truncate max-w-[160px]" title={patientName}>
                        {patientName}
                      </div>
                    </td>
                    <td className="px-3 py-3.5 align-middle whitespace-nowrap text-slate-700">
                      {formattedDate}
                    </td>
                    <td className="px-3 py-3.5 align-middle whitespace-nowrap text-slate-700">
                      {visitNo}
                    </td>
                    <td className="px-3 py-3.5 align-middle text-slate-700">
                      {consultant}
                    </td>
                    <td className="px-3 py-3.5 align-middle text-slate-700">
                      {dept?.name || 'General Medicine'}
                    </td>
                    <td className="px-3 py-3.5 align-middle text-slate-600">
                      None
                    </td>
                    <td className="px-3 py-3.5 align-middle text-slate-700">
                      {sponsor}
                    </td>
                    <td className="px-3 py-3.5 align-middle">
                      <div className="text-slate-700 font-medium">{orderNo}</div>
                      <div className="text-[10px] text-slate-400 truncate max-w-[140px]" title={`${order.serviceName} • ${formatCurrency(order.totalPrice || 0)}`}>
                        {order.serviceName} ({formatCurrency(order.totalPrice || 0)})
                      </div>
                    </td>
                    <td className="px-4 py-3.5 align-middle whitespace-nowrap">
                      <div className="flex flex-col items-start gap-0.5">
                        <button
                          id={`btn-bill-order-${order.id}`}
                          type="button"
                          onClick={() => onBillOrder([order.id], apt?.patientId || '', order.appointmentId)}
                          className="text-[#0073d1] hover:text-[#005bb5] font-semibold inline-flex items-center gap-1 cursor-pointer hover:underline"
                        >
                          <span>Create Invoice</span>
                          <Plus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onBillOrder([order.id], apt?.patientId || '', order.appointmentId)}
                          className="text-[#0073d1]/90 hover:text-[#005bb5] text-[11px] font-medium cursor-pointer hover:underline"
                        >
                          Action
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={page}
          totalPages={Math.ceil(pending.length / ITEMS)}
          totalItems={pending.length}
          itemsPerPage={ITEMS}
          onPageChange={setPage}
          colorTheme="blue"
        />
      </div>
    </div>
  );
});

PendingInvoiceList.displayName = 'PendingInvoiceList';
