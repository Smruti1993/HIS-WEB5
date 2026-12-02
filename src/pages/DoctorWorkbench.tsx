import React, { useState, useMemo } from 'react';
import { useData } from '../context/DataContext';
import { User, Activity, FileText, FlaskConical, Stethoscope, Microscope, X, Calendar, AlertTriangle, ChevronRight, ChevronDown, ChevronUp, Bell, Save, Receipt, DollarSign, ClipboardList } from 'lucide-react';
import { Appointment, ServiceOrder, Prescription, PrescriptionItem, EmployeeRole } from '../types';
import { useNavigate } from 'react-router-dom';

const VitalIndicator = ({ value, paramName, unit, light, vitalSignParameters }: { 
    value: number | string | undefined, 
    paramName: string, 
    unit?: string, 
    light?: boolean,
    vitalSignParameters: any[] 
}) => {
    const param = vitalSignParameters.find(p => p.name.toLowerCase() === paramName.toLowerCase());
    if (!param || value === undefined || value === null || isNaN(Number(value))) {
        return <span className={light ? "text-white" : ""}>{value ?? '-'} {unit}</span>;
    }
    
    const val = Number(value);
    const min = Number(param.referenceRangeMin);
    const max = Number(param.referenceRangeMax);

    if (val < min) return (
        <span className="inline-flex items-center gap-1 text-red-500 font-bold" title={`Low (Ref: ${min}-${max})`}>
            {val} <span className="text-[10px] animate-pulse">↓</span>
        </span>
    );
    if (val > max) return (
        <span className="inline-flex items-center gap-1 text-red-500 font-bold" title={`High (Ref: ${min}-${max})`}>
            {val} <span className="text-[10px] animate-pulse">↑</span>
        </span>
    );
    return <span className={light ? "text-white" : "text-slate-700 font-medium"}>{val} {unit}</span>;
};

// ─── Pending Balance Modal ──────────────────────────────────────────────────
type PendingSection = {
    pendingServiceOrders: ServiceOrder[];
    pendingRxItems: Array<PrescriptionItem & { rxDate: string; prescriptionId: string }>;
};

const PendingBalanceModal = ({ patientName, data, onClose }: {
    patientName: string;
    data: PendingSection;
    onClose: () => void;
}) => {
    const serviceTotal = data.pendingServiceOrders.reduce((acc, o) => acc + o.totalPrice, 0);
    const rxTotal = data.pendingRxItems.reduce((acc, i) => acc + (i.totalAmount ?? (i.unitPrice ?? 0) * i.totalQty), 0);
    const grandTotal = serviceTotal + rxTotal;

    return (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 animate-in fade-in duration-200">
            <div className="bg-white w-full max-w-2xl rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
                {/* Header */}
                <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-amber-50">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-amber-100 rounded-xl">
                            <Receipt className="w-5 h-5 text-amber-600" />
                        </div>
                        <div>
                            <h2 className="font-bold text-slate-800 text-base">Pending Balance</h2>
                            <p className="text-xs text-slate-500 mt-0.5">{patientName} — Services & Pharmacy yet to be invoiced/dispensed</p>
                        </div>
                    </div>
                    <button onClick={onClose} className="p-2 hover:bg-amber-100 rounded-full text-slate-400 hover:text-slate-600 transition-colors">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* Body */}
                <div className="p-5 overflow-y-auto max-h-[60vh] space-y-5">

                    {/* Pending Services */}
                    <div>
                        <div className="flex items-center gap-2 mb-2">
                            <div className="w-2 h-2 rounded-full bg-blue-500"></div>
                            <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">Pending Services (to be invoiced)</span>
                            <span className="ml-auto font-mono font-bold text-blue-700 text-sm">₹{serviceTotal.toFixed(2)}</span>
                        </div>
                        {data.pendingServiceOrders.length === 0 ? (
                            <p className="text-xs text-slate-400 italic pl-4">No pending service orders.</p>
                        ) : (
                            <div className="border border-blue-100 rounded-xl overflow-hidden">
                                {data.pendingServiceOrders.map((order, idx) => (
                                    <div key={order.id} className={`px-4 py-2.5 flex justify-between items-center text-xs ${
                                        idx % 2 === 0 ? 'bg-white' : 'bg-blue-50/30'
                                    } border-b border-blue-50 last:border-0`}>
                                        <div className="flex flex-col gap-0.5">
                                            <span className="font-medium text-slate-700">{order.serviceName}</span>
                                            <div className="flex items-center gap-2">
                                                {order.serviceCenter && <span className="text-[10px] text-slate-400">{order.serviceCenter}</span>}
                                                <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold ${
                                                    order.priority === 'Urgent' ? 'bg-red-100 text-red-700' : 'bg-slate-100 text-slate-500'
                                                }`}>{order.priority}</span>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-4 shrink-0 text-right">
                                            <span className="text-slate-400">Qty: {order.quantity}</span>
                                            <span className="text-slate-400">@₹{order.unitPrice.toFixed(2)}</span>
                                            <span className="font-bold text-slate-800">₹{order.totalPrice.toFixed(2)}</span>
                                        </div>
                                    </div>
                                ))}
                                <div className="bg-blue-50 px-4 py-2 flex justify-end text-xs font-bold text-blue-700 border-t border-blue-100">
                                    Service Sub-total: ₹{serviceTotal.toFixed(2)}
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Pending Pharmacy */}
                    <div>
                        <div className="flex items-center gap-2 mb-2">
                            <div className="w-2 h-2 rounded-full bg-purple-500"></div>
                            <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">Pending Pharmacy (to be dispensed)</span>
                            <span className="ml-auto font-mono font-bold text-purple-700 text-sm">₹{rxTotal.toFixed(2)}</span>
                        </div>
                        {data.pendingRxItems.length === 0 ? (
                            <p className="text-xs text-slate-400 italic pl-4">No pending pharmacy items.</p>
                        ) : (
                            <div className="border border-purple-100 rounded-xl overflow-hidden">
                                {data.pendingRxItems.map((item, idx) => {
                                    const amt = item.totalAmount ?? ((item.unitPrice ?? 0) * item.totalQty);
                                    return (
                                        <div key={item.id} className={`px-4 py-2.5 flex justify-between items-center text-xs ${
                                            idx % 2 === 0 ? 'bg-white' : 'bg-purple-50/30'
                                        } border-b border-purple-50 last:border-0`}>
                                            <div className="flex flex-col gap-0.5">
                                                <span className="font-medium text-slate-700">{item.itemName || item.genericName || 'Unknown Drug'}</span>
                                                <div className="flex items-center gap-2">
                                                    <span className="text-[10px] text-slate-400">{item.dose} — {item.frequency}</span>
                                                    <span className="text-[10px] text-slate-400">{item.noDays} days</span>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-4 shrink-0 text-right">
                                                <span className="text-slate-400">Qty: {item.totalQty}</span>
                                                {item.unitPrice != null && <span className="text-slate-400">@₹{item.unitPrice.toFixed(2)}</span>}
                                                <span className="font-bold text-slate-800">₹{amt.toFixed(2)}</span>
                                            </div>
                                        </div>
                                    );
                                })}
                                <div className="bg-purple-50 px-4 py-2 flex justify-end text-xs font-bold text-purple-700 border-t border-purple-100">
                                    Pharmacy Sub-total: ₹{rxTotal.toFixed(2)}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Footer */}
                <div className="px-6 py-4 border-t border-slate-100 bg-slate-50 flex justify-between items-center">
                    <div className="flex items-center gap-2 text-sm font-bold text-slate-700">
                        <DollarSign className="w-4 h-4 text-red-500" />
                        Total Pending: <span className="text-red-600 text-base ml-1">₹{grandTotal.toFixed(2)}</span>
                    </div>
                    <button onClick={onClose} className="px-5 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-xl font-bold text-sm transition-colors">
                        Close
                    </button>
                </div>
            </div>
        </div>
    );
};

const getNoteLabel = (noteType: string) => {
  const mapping: Record<string, string> = {
    'Visit History': 'Visit History',
    'Chief Complaint': 'Chief Complaint',
    'History of Present Illness': 'History of Present Illness',
    'Past History': 'Past History',
    'Family History': 'Family History',
    'Medication History': 'Medication History',
    'Allergies': 'Allergies & Intolerances',
    'Review of Systems': 'Review of Systems',
    'Physical Examination': 'Physical Examination',
    'Significant Sign': 'Significant Signs',
    'Diagnosis': 'Provisional Diagnosis',
    'Treatment Plan': 'Treatment Plan',
    'Treatment Desc': 'Prescription Notes',
    'Remark': 'Doctor Remarks'
  };
  return mapping[noteType] || noteType;
};

const EMRModal = ({ patientId, onClose }: { patientId: string, onClose: () => void }) => {
    const { patients, appointments, vitals, diagnoses, clinicalNotes, allergies, employees, departments, vitalSignParameters, patientDocuments } = useData();
    const [activeTab, setActiveTab] = useState('Overview');

    const patient = patients.find(p => p.id === patientId);
    if (!patient) return null;

    // Filter Data
    const patientApts = appointments.filter(a => a.patientId === patientId).sort((a,b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const aptIds = patientApts.map(a => a.id);
    
    const patientVitals = vitals.filter(v => aptIds.includes(v.appointmentId)).sort((a,b) => new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime());
    const patientDiagnoses = diagnoses.filter(d => aptIds.includes(d.appointmentId)).sort((a,b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime());
    const patientNotes = clinicalNotes.filter(n => aptIds.includes(n.appointmentId)).sort((a,b) => new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime());
    const patientAllergies = allergies.filter(a => a.patientId === patientId);

    const getDocName = (id: string) => {
        const doc = employees.find(e => e.id === id);
        return doc ? `Dr. ${doc.firstName} ${doc.lastName}` : 'Unknown';
    };

    const getDeptName = (id: string) => {
        const d = departments.find(dept => dept.id === id);
        return d ? d.name : '-';
    };

    const age = new Date().getFullYear() - new Date(patient.dob).getFullYear();

    return (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 animate-in fade-in duration-200">
             <div className="bg-white w-full max-w-6xl h-[85vh] rounded-2xl shadow-2xl flex overflow-hidden border border-slate-200">
                {/* Sidebar */}
                <div className="w-64 bg-slate-50 border-r border-slate-200 flex flex-col shrink-0">
                    {/* Patient Info */}
                    <div className="p-6 border-b border-slate-200 bg-white">
                         <div className="w-16 h-16 bg-blue-100 rounded-full mx-auto mb-3 flex items-center justify-center text-blue-600 border-2 border-blue-50">
                            <User className="w-8 h-8" />
                         </div>
                         <h3 className="text-center font-bold text-slate-800 text-lg">{patient.firstName} {patient.lastName}</h3>
                         <div className="text-center text-xs text-slate-500 mt-1">{patient.gender.toUpperCase()} • {age} Years</div>
                         <div className="text-center text-xs text-slate-400 mt-1 font-mono">ID: {patient.id.slice(-6).toUpperCase()}</div>
                    </div>
                    {/* Nav */}
                    <nav className="flex-1 p-4 space-y-1 overflow-y-auto">
                        {['Overview', 'Clinical Notes', 'Vitals History', 'Visit History', 'Allergies', 'Documents'].map(t => (
                            <button 
                                key={t} 
                                onClick={() => setActiveTab(t)}
                                className={`w-full flex items-center justify-between px-4 py-3 text-sm font-medium rounded-lg transition-all ${
                                    activeTab === t 
                                    ? 'bg-blue-600 text-white shadow-md' 
                                    : 'text-slate-600 hover:bg-slate-200'
                                }`}
                            >
                                {t}
                                {activeTab === t && <ChevronRight className="w-4 h-4 opacity-75" />}
                            </button>
                        ))}
                    </nav>
                </div>

                {/* Content */}
                <div className="flex-1 flex flex-col min-w-0 bg-slate-50/30">
                    <div className="h-16 border-b border-slate-200 flex items-center justify-between px-8 bg-white shrink-0">
                        <div className="flex items-center gap-2">
                            <FileText className="w-5 h-5 text-blue-600" />
                            <h2 className="text-xl font-bold text-slate-800">Electronic Medical Record</h2>
                        </div>
                        <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-full text-slate-400 hover:text-slate-600 transition-colors">
                            <X className="w-6 h-6" />
                        </button>
                    </div>

                    <div className="flex-1 overflow-y-auto p-8">
                        {/* OVERVIEW TAB */}
                        {activeTab === 'Overview' && (
                            <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2">
                                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                                    <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-100">
                                        <div className="text-slate-500 text-xs font-bold uppercase tracking-wider mb-1">Last Visit</div>
                                        <div className="font-bold text-slate-800 text-lg">
                                            {patientApts[0] ? new Date(patientApts[0].date).toLocaleDateString() : 'N/A'}
                                        </div>
                                    </div>
                                    <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-100">
                                        <div className="text-slate-500 text-xs font-bold uppercase tracking-wider mb-1">Total Visits</div>
                                        <div className="font-bold text-slate-800 text-lg">{patientApts.length}</div>
                                    </div>
                                    <div className={`p-4 rounded-xl shadow-sm border ${patientAllergies.length > 0 ? 'bg-red-50 border-red-100' : 'bg-green-50 border-green-100'}`}>
                                        <div className={`text-xs font-bold uppercase tracking-wider mb-1 ${patientAllergies.length > 0 ? 'text-red-600' : 'text-green-600'}`}>Active Allergies</div>
                                        <div className={`font-bold text-lg ${patientAllergies.length > 0 ? 'text-red-700' : 'text-green-700'}`}>{patientAllergies.length}</div>
                                    </div>
                                    <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-100">
                                        <div className="text-slate-500 text-xs font-bold uppercase tracking-wider mb-1">Last BP</div>
                                        <div className="font-bold text-slate-800 text-lg flex gap-1">
                                            {patientVitals[0] ? (
                                                <>
                                                    <VitalIndicator value={patientVitals[0].bpSystolic} paramName="Intravascular systolic" vitalSignParameters={vitalSignParameters} />
                                                    <span className="text-slate-300">/</span>
                                                    <VitalIndicator value={patientVitals[0].bpDiastolic} paramName="Intravascular diastolic" vitalSignParameters={vitalSignParameters} />
                                                </>
                                            ) : '-'}
                                        </div>
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                                    <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-5">
                                        <h4 className="font-bold text-slate-800 mb-4 flex items-center gap-2">
                                            <Activity className="w-4 h-4 text-blue-500" /> Recent Vitals
                                        </h4>
                                        {patientVitals.length > 0 ? (
                                            <div className="space-y-3">
                                                {patientVitals.slice(0, 3).map((v, i) => (
                                                    <div key={i} className="flex justify-between items-center text-sm border-b border-slate-50 pb-2 last:border-0">
                                                        <span className="text-slate-500">{new Date(v.recordedAt).toLocaleDateString()}</span>
                                                        <div className="font-medium flex items-center gap-2">
                                                            <div className="flex gap-1">
                                                                <VitalIndicator value={v.bpSystolic} paramName="Intravascular systolic" vitalSignParameters={vitalSignParameters} />/ 
                                                                <VitalIndicator value={v.bpDiastolic} paramName="Intravascular diastolic" vitalSignParameters={vitalSignParameters} />
                                                            </div>
                                                            <span className="text-slate-300">|</span>
                                                            <VitalIndicator value={v.pulse} paramName="Pulse" vitalSignParameters={vitalSignParameters} />
                                                            <span className="text-slate-300">|</span>
                                                            <VitalIndicator value={v.temperature} paramName="Temperature" unit="°C" vitalSignParameters={vitalSignParameters} />
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        ) : <div className="text-slate-400 text-sm italic">No vitals recorded.</div>}
                                    </div>

                                    <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-5">
                                        <h4 className="font-bold text-slate-800 mb-4 flex items-center gap-2">
                                            <AlertTriangle className="w-4 h-4 text-orange-500" /> Recent Diagnosis
                                        </h4>
                                        {patientDiagnoses.length > 0 ? (
                                            <div className="space-y-3">
                                                {patientDiagnoses.slice(0, 3).map((d, i) => (
                                                    <div key={i} className="flex justify-between items-center text-sm border-b border-slate-50 pb-2 last:border-0">
                                                        <span className="font-medium text-slate-800">{d.description}</span>
                                                        <span className="text-xs px-2 py-0.5 bg-slate-100 rounded text-slate-500">{d.type}</span>
                                                    </div>
                                                ))}
                                            </div>
                                        ) : <div className="text-slate-400 text-sm italic">No diagnosis recorded.</div>}
                                    </div>
                                </div>
                            </div>
                        )}

                        {/* CLINICAL NOTES TAB */}
                        {activeTab === 'Clinical Notes' && (
                            <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2">
                                {patientNotes.length === 0 ? (
                                    <div className="text-center py-10 text-slate-400">No clinical notes found.</div>
                                ) : (
                                    patientNotes.map((note, idx) => {
                                        const apt = patientApts.find(a => a.id === note.appointmentId);
                                        return (
                                            <div key={idx} className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
                                                <div className="bg-slate-50 px-4 py-2 border-b border-slate-100 flex justify-between items-center">
                                                    <div className="flex items-center gap-2">
                                                        <Calendar className="w-3 h-3 text-slate-400" />
                                                        <span className="text-xs font-bold text-slate-600">
                                                            {new Date(note.recordedAt).toLocaleString()}
                                                        </span>
                                                        <span className="text-slate-300">|</span>
                                                        <span className="text-xs font-medium text-blue-600">{getNoteLabel(note.noteType)}</span>
                                                    </div>
                                                    <span className="text-xs text-slate-400">{getDocName(apt?.doctorId || '')}</span>
                                                </div>
                                                <div className="p-4 text-sm text-slate-700 leading-relaxed whitespace-pre-wrap" dangerouslySetInnerHTML={{__html: note.description}} />
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                        )}

                        {/* VITALS HISTORY TAB */}
                        {activeTab === 'Vitals History' && (
                            <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden animate-in fade-in slide-in-from-bottom-2">
                                <table className="w-full text-sm text-left">
                                    <thead className="bg-slate-50 text-slate-500">
                                        <tr>
                                            <th className="px-6 py-3 font-semibold">Date & Time</th>
                                            <th className="px-6 py-3 font-semibold">BP (mmHg)</th>
                                            <th className="px-6 py-3 font-semibold">Pulse (bpm)</th>
                                            <th className="px-6 py-3 font-semibold">Temp (°C)</th>
                                            <th className="px-6 py-3 font-semibold">SpO2 (%)</th>
                                            <th className="px-6 py-3 font-semibold">Weight (kg)</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {patientVitals.length === 0 ? (
                                            <tr><td colSpan={6} className="px-6 py-8 text-center text-slate-400">No vitals recorded.</td></tr>
                                        ) : (
                                            patientVitals.map(v => (
                                                <tr key={v.id} className="hover:bg-slate-50 transition-colors">
                                                    <td className="px-6 py-4 text-slate-500 font-medium">{new Date(v.recordedAt).toLocaleString()}</td>
                                                    <td className="px-6 py-4">
                                                        <div className="flex gap-1">
                                                            <VitalIndicator value={v.bpSystolic} paramName="Intravascular systolic" vitalSignParameters={vitalSignParameters} />
                                                            <span className="text-slate-300">/</span>
                                                            <VitalIndicator value={v.bpDiastolic} paramName="Intravascular diastolic" vitalSignParameters={vitalSignParameters} />
                                                        </div>
                                                    </td>
                                                    <td className="px-6 py-4"><VitalIndicator value={v.pulse} paramName="Pulse" vitalSignParameters={vitalSignParameters} /></td>
                                                    <td className="px-6 py-4"><VitalIndicator value={v.temperature} paramName="Temperature" unit="°C" vitalSignParameters={vitalSignParameters} /></td>
                                                    <td className="px-6 py-4"><VitalIndicator value={v.spo2} paramName="Oxygen Saturation" unit="%" vitalSignParameters={vitalSignParameters} /></td>
                                                    <td className="px-6 py-4"><VitalIndicator value={v.weight} paramName="Weight" unit="kg" vitalSignParameters={vitalSignParameters} /></td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        )}

                        {/* VISIT HISTORY TAB */}
                        {activeTab === 'Visit History' && (
                            <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden animate-in fade-in slide-in-from-bottom-2">
                                <table className="w-full text-sm text-left">
                                    <thead className="bg-slate-50 text-slate-500">
                                        <tr>
                                            <th className="px-6 py-3 font-semibold">Date</th>
                                            <th className="px-6 py-3 font-semibold">Doctor</th>
                                            <th className="px-6 py-3 font-semibold">Department</th>
                                            <th className="px-6 py-3 font-semibold">Status</th>
                                            <th className="px-6 py-3 font-semibold">Type</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {patientApts.map(apt => (
                                            <tr key={apt.id} className="hover:bg-slate-50">
                                                <td className="px-6 py-4 font-medium">{new Date(apt.date).toLocaleDateString()}</td>
                                                <td className="px-6 py-4">{getDocName(apt.doctorId)}</td>
                                                <td className="px-6 py-4">{getDeptName(apt.departmentId)}</td>
                                                <td className="px-6 py-4">
                                                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-bold ${
                                                        apt.status === 'Completed' ? 'bg-green-100 text-green-700' : 
                                                        apt.status === 'Cancelled' ? 'bg-red-100 text-red-700' : 'bg-blue-100 text-blue-700'
                                                    }`}>
                                                        {apt.status}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-slate-500">{apt.visitType || 'New Visit'}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}

                        {/* ALLERGIES TAB */}
                        {activeTab === 'Allergies' && (
                            <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden animate-in fade-in slide-in-from-bottom-2">
                                <table className="w-full text-sm text-left">
                                    <thead className="bg-slate-50 text-slate-500">
                                        <tr>
                                            <th className="px-6 py-3 font-semibold">Allergen</th>
                                            <th className="px-6 py-3 font-semibold">Severity</th>
                                            <th className="px-6 py-3 font-semibold">Reaction</th>
                                            <th className="px-6 py-3 font-semibold">Status</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {patientAllergies.length === 0 ? (
                                            <tr><td colSpan={4} className="px-6 py-8 text-center text-slate-400">No allergies recorded.</td></tr>
                                        ) : (
                                            patientAllergies.map(al => (
                                                <tr key={al.id} className="hover:bg-slate-50">
                                                    <td className="px-6 py-4 font-bold text-slate-700">{al.allergen}</td>
                                                    <td className="px-6 py-4">
                                                        <span className={`px-2 py-1 rounded text-xs font-bold ${
                                                            al.severity === 'Severe' ? 'bg-red-100 text-red-700' :
                                                            al.severity === 'Moderate' ? 'bg-orange-100 text-orange-700' : 'bg-yellow-100 text-yellow-700'
                                                        }`}>
                                                            {al.severity}
                                                        </span>
                                                    </td>
                                                    <td className="px-6 py-4">{al.reaction}</td>
                                                    <td className="px-6 py-4 text-slate-500">{al.status}</td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        )}

                        {/* DOCUMENTS TAB */}
                        {activeTab === 'Documents' && (
                            <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden animate-in fade-in slide-in-from-bottom-2">
                                <table className="w-full text-sm text-left">
                                    <thead className="bg-slate-50 text-slate-500">
                                        <tr>
                                            <th className="px-6 py-3 font-semibold">Document Name</th>
                                            <th className="px-6 py-3 font-semibold">Type</th>
                                            <th className="px-6 py-3 font-semibold">Upload Date</th>
                                            <th className="px-6 py-3 font-semibold">Size</th>
                                            <th className="px-6 py-3 font-semibold text-center">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {patientDocuments.filter(d => d.patientId === patientId).length === 0 ? (
                                            <tr><td colSpan={5} className="px-6 py-8 text-center text-slate-400">No documents uploaded for this patient.</td></tr>
                                        ) : (
                                            patientDocuments
                                                .filter(d => d.patientId === patientId)
                                                .sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime())
                                                .map(doc => (
                                                    <tr key={doc.id} className="hover:bg-slate-50 transition-colors">
                                                        <td className="px-6 py-4">
                                                            <div className="flex items-center gap-2 font-medium text-slate-700">
                                                                <FileText className="w-4 h-4 text-blue-400" />
                                                                {doc.name}
                                                            </div>
                                                        </td>
                                                        <td className="px-6 py-4 text-slate-500 text-xs lowercase">
                                                            {doc.fileType.split('/')[1] || 'File'}
                                                        </td>
                                                        <td className="px-6 py-4 text-slate-500">{new Date(doc.uploadedAt).toLocaleDateString()}</td>
                                                        <td className="px-6 py-4 text-slate-500 text-xs">
                                                            {(doc.size / 1024).toFixed(1)} KB
                                                        </td>
                                                        <td className="px-6 py-4">
                                                            <div className="flex justify-center gap-3">
                                                                <button 
                                                                    onClick={() => {
                                                                        const win = window.open();
                                                                        if (win) {
                                                                            win.document.write(`<iframe src="${doc.fileData}" frameborder="0" style="border:0; top:0px; left:0px; bottom:0px; right:0px; width:100%; height:100%;" allowfullscreen></iframe>`);
                                                                        }
                                                                    }}
                                                                    className="text-indigo-600 hover:text-indigo-800 font-bold transition-colors"
                                                                >
                                                                    View
                                                                </button>
                                                                <a 
                                                                    href={doc.fileData} 
                                                                    download={doc.name}
                                                                    className="text-emerald-600 hover:text-emerald-800 font-bold transition-colors flex items-center gap-1"
                                                                >
                                                                    <Save className="w-3.5 h-3.5" /> Download
                                                                </a>
                                                            </div>
                                                        </td>
                                                    </tr>
                                                ))
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </div>
             </div>
        </div>
    );
};

export const DoctorWorkbench = () => {
  const {
    appointments, patients, vitals, diagnoses, allergies,
    saveVitalSign, updateAppointment, vitalSignParameters,
    serviceOrders, prescriptions, employees, departments, user, formatCurrency
  } = useData();
  const navigate = useNavigate();

  // --- EMR State ---
  const [showEMR, setShowEMR] = useState(false);
  const [emrPatientId, setEmrPatientId] = useState<string | null>(null);

  // --- Pending Balance Modal State ---
  const [pendingModal, setPendingModal] = useState<{ patientName: string; data: PendingSection } | null>(null);

  // --- Filter State ---
  const todayStr = new Date().toISOString().split('T')[0];
  const [mrnFilter, setMrnFilter] = useState('');
  const [patientNameFilter, setPatientNameFilter] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('');
  const [consultantFilter, setConsultantFilter] = useState('');
  const [filterByDept, setFilterByDept] = useState(false);
  const [visitDateFrom, setVisitDateFrom] = useState(todayStr);
  const [visitDateTo, setVisitDateTo] = useState(todayStr);
  const [visitTypeFilter, setVisitTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('All Status');

  const [subTab, setSubTab] = useState<'Checked-In' | 'Checked-Out' | 'Not Checked-In'>('Checked-In');
  const [expandedAptId, setExpandedAptId] = useState<string | null>(null);

  // --- Vitals Modal ---
  const [showVitalsModal, setShowVitalsModal] = useState(false);
  const [selectedAppointment, setSelectedAppointment] = useState<Appointment | null>(null);
  const [vitalsForm, setVitalsForm] = useState({
      bpSystolic: '', bpDiastolic: '', temperature: '', pulse: '', weight: '', height: '', spo2: ''
  });

  const doctorsList = useMemo(
    () => employees.filter(e => e.role === EmployeeRole.DOCTOR),
    [employees]
  );

  // --- Base Filtering (before sub-tab split so tab counts are accurate) ---
  const baseFilteredAppointments = useMemo(() => {
    return appointments.filter(apt => {
      if (visitDateFrom && apt.date < visitDateFrom) return false;
      if (visitDateTo && apt.date > visitDateTo) return false;

      const patient = patients.find(p => p.id === apt.patientId);
      const mrn = patient?.id || apt.patientId || '';
      const fullName = patient ? `${patient.firstName} ${patient.lastName}`.toLowerCase() : '';

      if (mrnFilter && !mrn.toLowerCase().includes(mrnFilter.toLowerCase())) return false;
      if (patientNameFilter && !fullName.includes(patientNameFilter.toLowerCase())) return false;

      if (departmentFilter && apt.departmentId !== departmentFilter) return false;
      if (filterByDept && !departmentFilter && (user as any)?.departmentId && apt.departmentId !== (user as any).departmentId) return false;

      if (consultantFilter && apt.doctorId !== consultantFilter) return false;
      if (visitTypeFilter && (apt.visitType || 'New Visit') !== visitTypeFilter) return false;
      if (statusFilter !== 'All Status' && apt.status !== statusFilter) return false;

      return true;
    }).sort((a, b) => {
      const da = `${a.date} ${a.time || ''}`;
      const db = `${b.date} ${b.time || ''}`;
      return da.localeCompare(db);
    });
  }, [
    appointments, patients, mrnFilter, patientNameFilter,
    departmentFilter, consultantFilter, filterByDept,
    visitDateFrom, visitDateTo, visitTypeFilter, statusFilter, user
  ]);

  const checkedInApts = useMemo(
    () => baseFilteredAppointments.filter(a => ['Checked-In', 'In-Consultation'].includes(a.status)),
    [baseFilteredAppointments]
  );
  const checkedOutApts = useMemo(
    () => baseFilteredAppointments.filter(a => ['Completed', 'Checked-Out'].includes(a.status)),
    [baseFilteredAppointments]
  );
  const notCheckedInApts = useMemo(
    () => baseFilteredAppointments.filter(a => a.status === 'Scheduled'),
    [baseFilteredAppointments]
  );

  const filteredAppointments = useMemo(() => {
    if (subTab === 'Checked-In') return checkedInApts;
    if (subTab === 'Checked-Out') return checkedOutApts;
    return notCheckedInApts;
  }, [subTab, checkedInApts, checkedOutApts, notCheckedInApts]);

  const handleClearFilters = () => {
    setMrnFilter('');
    setPatientNameFilter('');
    setDepartmentFilter('');
    setConsultantFilter('');
    setFilterByDept(false);
    setVisitDateFrom(todayStr);
    setVisitDateTo(todayStr);
    setVisitTypeFilter('');
    setStatusFilter('All Status');
  };

  // Get appointment IDs for this patient
  const getPatientAptIds = (patientId: string) =>
      appointments.filter(a => a.patientId === patientId).map(a => a.id);

  // Pending service orders = ordered but not yet invoiced
  const getPendingServiceOrders = (patientId: string): ServiceOrder[] => {
      const aptIds = getPatientAptIds(patientId);
      return serviceOrders.filter(o =>
          aptIds.includes(o.appointmentId) &&
          o.status !== 'Cancelled' &&
          o.billingStatus === 'Pending'
      );
  };

  // Pending pharmacy items = prescription items not yet dispensed
  const getPendingRxItems = (patientId: string): Array<PrescriptionItem & { rxDate: string; prescriptionId: string }> => {
      const patientRx = prescriptions.filter(rx =>
          rx.patientId === patientId &&
          rx.status !== 'Cancelled' &&
          rx.status !== 'Dispensed'
      );
      const items: Array<PrescriptionItem & { rxDate: string; prescriptionId: string }> = [];
      patientRx.forEach(rx => {
          rx.items
              .filter(i => i.status === 'Pending')
              .forEach(i => items.push({ ...i, rxDate: rx.orderDate, prescriptionId: rx.id }));
      });
      return items;
  };

  const getPatientBalance = (patientId: string) => {
      const svcTotal = getPendingServiceOrders(patientId).reduce((acc, o) => acc + o.totalPrice, 0);
      const rxTotal = getPendingRxItems(patientId).reduce((acc, i) => acc + (i.totalAmount ?? ((i.unitPrice ?? 0) * i.totalQty)), 0);
      return svcTotal + rxTotal;
  };

  const getLatestVitals = (aptId: string) => {
      return vitals.filter(v => v.appointmentId === aptId).sort((a,b) => new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime())[0];
  };

  const getDiagnoses = (aptId: string) => {
      return diagnoses.filter(d => d.appointmentId === aptId).map(d => d.description).join(', ');
  };

  const handleCaptureVitals = (apt: Appointment) => {
      setSelectedAppointment(apt);
      setVitalsForm({ bpSystolic: '', bpDiastolic: '', temperature: '', pulse: '', weight: '', height: '', spo2: '' });
      setShowVitalsModal(true);
  };

  const submitVitals = (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedAppointment) return;

      saveVitalSign({
          id: Date.now().toString(),
          appointmentId: selectedAppointment.id,
          recordedAt: new Date().toISOString(),
          bpSystolic: Number(vitalsForm.bpSystolic),
          bpDiastolic: Number(vitalsForm.bpDiastolic),
          temperature: Number(vitalsForm.temperature),
          pulse: Number(vitalsForm.pulse),
          weight: Number(vitalsForm.weight),
          height: Number(vitalsForm.height),
          spo2: Number(vitalsForm.spo2)
      });

      if (selectedAppointment.status === 'Checked-In' || selectedAppointment.status === 'Scheduled') {
          updateAppointment(selectedAppointment.id, { status: 'In-Consultation' });
      }

      setShowVitalsModal(false);
  };

  const handleSelectPatient = (apt: Appointment) => {
      if (apt.status === 'Scheduled') {
          updateAppointment(apt.id, { status: 'Checked-In', checkInTime: new Date().toISOString() });
      }
      navigate(`/consultation/${apt.id}`);
  };

  const handleOpenEMR = (patientId: string) => {
      setEmrPatientId(patientId);
      setShowEMR(true);
  };

  const handleOpenPendingInvoices = (patientId: string, patientName: string) => {
      setPendingModal({
          patientName,
          data: {
              pendingServiceOrders: getPendingServiceOrders(patientId),
              pendingRxItems: getPendingRxItems(patientId)
          }
      });
  };

  const formatApptTime = (timeStr?: string) => {
    if (!timeStr) return '—';
    const [h, m] = timeStr.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return timeStr;
    const ampm = h >= 12 ? 'PM' : 'AM';
    const hr = h % 12 || 12;
    return `${String(hr).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
  };

  return (
    <div className="flex flex-col h-full bg-[#f4f7fb] -m-6 p-4 sm:p-5 overflow-hidden gap-4">
      {pendingModal && (
          <PendingBalanceModal
              patientName={pendingModal.patientName}
              data={pendingModal.data}
              onClose={() => setPendingModal(null)}
          />
      )}

      {/* Top Filter Card (matching Screenshot 1) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 shrink-0 space-y-3">
        {/* Row 1 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-center">
          <div className="lg:col-span-2 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">MRN</label>
            <input
              type="text"
              placeholder="Enter MRN"
              value={mrnFilter}
              onChange={e => setMrnFilter(e.target.value)}
              className="w-full h-9 border border-slate-200 rounded-lg px-3 text-xs bg-slate-50/70 focus:bg-white focus:border-[#0073d1] focus:ring-2 focus:ring-[#0073d1]/15 outline-none transition-all"
            />
          </div>

          <div className="lg:col-span-4 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Patient Name</label>
            <input
              type="text"
              placeholder="Search by name..."
              value={patientNameFilter}
              onChange={e => setPatientNameFilter(e.target.value)}
              className="w-full h-9 border border-slate-200 rounded-lg px-3 text-xs bg-slate-50/70 focus:bg-white focus:border-[#0073d1] focus:ring-2 focus:ring-[#0073d1]/15 outline-none transition-all"
            />
          </div>

          <div className="lg:col-span-2 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Department</label>
            <div className="relative w-full">
              <select
                value={departmentFilter}
                onChange={e => setDepartmentFilter(e.target.value)}
                className="w-full h-9 appearance-none border border-slate-200 rounded-lg pl-3 pr-7 text-xs bg-white focus:border-[#0073d1] focus:ring-2 focus:ring-[#0073d1]/15 outline-none"
              >
                <option value="">-- Select --</option>
                {departments.map(d => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="lg:col-span-2 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Consultant</label>
            <div className="relative w-full">
              <select
                value={consultantFilter}
                onChange={e => setConsultantFilter(e.target.value)}
                className="w-full h-9 appearance-none border border-slate-200 rounded-lg pl-3 pr-7 text-xs bg-white focus:border-[#0073d1] focus:ring-2 focus:ring-[#0073d1]/15 outline-none"
              >
                <option value="">-- Select --</option>
                {doctorsList.map(doc => (
                  <option key={doc.id} value={doc.id}>{doc.firstName} {doc.lastName}</option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="lg:col-span-2 flex items-center gap-2 justify-start lg:justify-end">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={filterByDept}
                onChange={e => setFilterByDept(e.target.checked)}
                className="rounded border-slate-300 text-[#0073d1] focus:ring-[#0073d1]"
              />
              <span>Filter by Department</span>
            </label>
          </div>
        </div>

        {/* Row 2 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-center">
          <div className="lg:col-span-3 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Visit Date From</label>
            <input
              type="date"
              value={visitDateFrom}
              onChange={e => setVisitDateFrom(e.target.value)}
              className="w-full h-9 border border-slate-200 rounded-lg px-3 text-xs bg-slate-50/70 focus:bg-white focus:border-[#0073d1] focus:ring-2 focus:ring-[#0073d1]/15 outline-none"
            />
          </div>

          <div className="lg:col-span-3 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Visit Date To</label>
            <input
              type="date"
              value={visitDateTo}
              onChange={e => setVisitDateTo(e.target.value)}
              className="w-full h-9 border border-slate-200 rounded-lg px-3 text-xs bg-slate-50/70 focus:bg-white focus:border-[#0073d1] focus:ring-2 focus:ring-[#0073d1]/15 outline-none"
            />
          </div>

          <div className="lg:col-span-2 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Visit Type</label>
            <div className="relative w-full">
              <select
                value={visitTypeFilter}
                onChange={e => setVisitTypeFilter(e.target.value)}
                className="w-full h-9 appearance-none border border-slate-200 rounded-lg pl-3 pr-7 text-xs bg-slate-50/70 focus:bg-white focus:border-[#0073d1] outline-none"
              >
                <option value="">-- Select --</option>
                <option value="New Visit">New Visit</option>
                <option value="Follow-up">Follow-up</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="lg:col-span-2 flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">Encounter Status</label>
            <div className="relative w-full">
              <select
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value)}
                className="w-full h-9 appearance-none border border-slate-200 rounded-lg pl-3 pr-7 text-xs bg-white focus:border-[#0073d1] outline-none"
              >
                <option value="All Status">All Status</option>
                <option value="Checked-In">Checked-In</option>
                <option value="In-Consultation">In-Consultation</option>
                <option value="Completed">Completed</option>
                <option value="Scheduled">Scheduled</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="lg:col-span-2 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleClearFilters}
              className="px-3.5 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors cursor-pointer"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => setExpandedAptId(null)}
              className="px-4 h-8 rounded-lg bg-[#0073d1] hover:bg-[#005bb5] text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
            >
              Search
            </button>
          </div>
        </div>
      </div>

      {/* Main White Card Container */}
      <div className="flex-1 overflow-hidden bg-white rounded-2xl shadow-xs border border-slate-200 flex flex-col">
        {/* 3-Tab Underline Bar */}
        <div className="flex border-b border-slate-200 shrink-0 overflow-x-auto">
          {[
            { id: 'Checked-In' as const, label: 'Checked In Patients', count: checkedInApts.length, dot: 'bg-[#0073d1]', badge: 'bg-blue-50 text-[#0073d1]' },
            { id: 'Checked-Out' as const, label: 'Checked Out Patient', count: checkedOutApts.length, dot: 'bg-amber-500', badge: 'bg-amber-50 text-amber-700' },
            { id: 'Not Checked-In' as const, label: 'Not Checked In Patients', count: notCheckedInApts.length, dot: 'bg-emerald-500', badge: 'bg-emerald-50 text-emerald-700' },
          ].map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => { setSubTab(tab.id); setExpandedAptId(null); }}
              className={`flex-1 min-w-[180px] py-3 px-4 flex items-center justify-center gap-2 text-xs font-semibold transition-colors relative cursor-pointer ${
                subTab === tab.id
                  ? 'text-slate-900 after:content-[""] after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[2.5px] after:bg-[#0073d1]'
                  : 'text-slate-500 hover:text-slate-800 hover:bg-slate-50/70'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${tab.dot}`} />
              <span>{tab.label}</span>
              <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${tab.badge}`}>
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        {/* Patient Table + Expandable Drawer */}
        <div className="overflow-auto flex-1 custom-scrollbar">
          <table className="w-full text-left border-collapse">
            <thead className="bg-slate-50/90 sticky top-0 z-10 border-b border-slate-200">
              <tr className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                <th className="px-4 py-3">PATIENT</th>
                <th className="px-3 py-3">MRN</th>
                <th className="px-3 py-3">APPT. TIME</th>
                <th className="px-3 py-3">AGE</th>
                <th className="px-3 py-3">GENDER</th>
                <th className="px-3 py-3">CONSULTANT</th>
                <th className="px-3 py-3">DEPARTMENT</th>
                <th className="px-3 py-3 text-center">QUEUE</th>
                <th className="px-3 py-3 text-center">STATUS</th>
                <th className="px-4 py-3 text-right">VITAL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredAppointments.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-16 text-center text-slate-400">
                    <User className="w-10 h-10 mx-auto mb-2 opacity-20" />
                    <p className="text-sm font-medium">No patients found for the selected criteria.</p>
                  </td>
                </tr>
              ) : (
                filteredAppointments.map((apt, idx) => {
                  const patient = patients.find(p => p.id === apt.patientId);
                  const doctor = employees.find(e => e.id === apt.doctorId);
                  const dept = departments.find(d => d.id === apt.departmentId);
                  const balance = getPatientBalance(apt.patientId);
                  const latestVitals = getLatestVitals(apt.id);
                  const diagnosisText = getDiagnoses(apt.id);
                  const age = patient?.dob ? new Date().getFullYear() - new Date(patient.dob).getFullYear() : 0;
                  const activeAllergies = allergies.filter(a => a.patientId === apt.patientId && a.status === 'Active');
                  const initials = `${patient?.firstName?.[0] || ''}${patient?.lastName?.[0] || ''}`.toUpperCase() || 'PT';
                  const fullName = patient ? `${patient.firstName} ${patient.lastName}` : 'Unknown Patient';
                  const mrnShort = patient?.id ? patient.id.slice(-10).toUpperCase() : '—';
                  const isExpanded = expandedAptId === apt.id;
                  const queueNo = idx + 1;

                  const statusLabel =
                    apt.status === 'Checked-In' ? 'Checked - in' :
                    apt.status === 'In-Consultation' ? 'In Consultation' :
                    apt.status === 'Completed' ? 'Checked Out' : apt.status;

                  return (
                    <React.Fragment key={apt.id}>
                      {/* Main Row */}
                      <tr
                        onClick={() => setExpandedAptId(isExpanded ? null : apt.id)}
                        className={`cursor-pointer transition-colors ${isExpanded ? 'bg-blue-50/40' : 'hover:bg-slate-50/80'}`}
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <div className="relative shrink-0">
                              <div className="w-9 h-9 rounded-full bg-[#0073d1] text-white font-bold text-xs flex items-center justify-center overflow-hidden shadow-xs">
                                {patient?.photoUrl ? (
                                  <img src={patient.photoUrl} alt={fullName} className="w-full h-full object-cover" />
                                ) : (
                                  <span>{initials}</span>
                                )}
                              </div>
                              {activeAllergies.length > 0 && (
                                <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-red-500 border-2 border-white rounded-full" title="Active Allergy" />
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="font-bold text-slate-800 text-xs truncate">{fullName}</div>
                              <div className="text-[10px] text-slate-400 uppercase tracking-wide flex items-center gap-1.5">
                                <span>{apt.visitType === 'Follow-up' ? 'FOLLOW-UP' : 'NEW PATIENT'}</span>
                                {activeAllergies.length > 0 && (
                                  <span className="text-red-600 font-bold">• ALLERGY</span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 font-mono text-[11px] text-slate-500">{mrnShort}</td>
                        <td className="px-3 py-3 font-semibold text-slate-700 whitespace-nowrap">{formatApptTime(apt.time)}</td>
                        <td className="px-3 py-3 text-slate-600 whitespace-nowrap">{age > 0 ? `${age} Years` : '—'}</td>
                        <td className="px-3 py-3 text-slate-600 uppercase">{patient?.gender || '—'}</td>
                        <td className="px-3 py-3 text-slate-700 font-medium">{doctor ? `${doctor.firstName} ${doctor.lastName}` : '—'}</td>
                        <td className="px-3 py-3 text-slate-600 uppercase">{dept?.name || '—'}</td>
                        <td className="px-3 py-3 text-center">
                          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-blue-50 text-[#0073d1] font-bold text-[11px]">
                            {queueNo}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-center">
                          <span className={`inline-flex items-center px-2.5 py-1 rounded-md text-[11px] font-semibold ${
                            apt.status === 'In-Consultation' ? 'bg-blue-100 text-blue-700' :
                            apt.status === 'Checked-In' ? 'bg-slate-100 text-slate-700' :
                            apt.status === 'Completed' ? 'bg-amber-100 text-amber-700' :
                            'bg-emerald-50 text-emerald-700'
                          }`}>
                            {statusLabel}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            {latestVitals ? (
                              <span className="inline-flex items-center gap-1 text-emerald-600 font-semibold text-[11px]">
                                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                                {new Date(latestVitals.recordedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-slate-400 text-[11px]">
                                <span className="w-2 h-2 rounded-full bg-slate-300" />
                                N/A
                              </span>
                            )}
                            {isExpanded ? <ChevronUp className="w-3.5 h-3.5 text-slate-400" /> : <ChevronDown className="w-3.5 h-3.5 text-slate-400" />}
                          </div>
                        </td>
                      </tr>

                      {/* Expanded 4-Card Detail Drawer */}
                      {isExpanded && (
                        <tr className="bg-slate-50/70">
                          <td colSpan={10} className="p-4 border-t border-b border-slate-200">
                            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                              {/* Card 1: PATIENT INFO */}
                              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs flex flex-col justify-between">
                                <div>
                                  <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-3">PATIENT INFO</div>
                                  <div className="flex items-center gap-3 mb-3">
                                    <div className="w-11 h-11 rounded-full bg-[#0073d1] text-white font-bold text-sm flex items-center justify-center overflow-hidden shrink-0">
                                      {patient?.photoUrl ? (
                                        <img src={patient.photoUrl} alt={fullName} className="w-full h-full object-cover" />
                                      ) : (
                                        <span>{initials}</span>
                                      )}
                                    </div>
                                    <div className="min-w-0">
                                      <div className="font-bold text-slate-800 text-sm truncate">{fullName}</div>
                                      <div className="text-[11px] text-slate-500">
                                        {age > 0 ? `${age} Years` : '—'} • {patient?.gender?.toUpperCase() || '—'}
                                      </div>
                                    </div>
                                  </div>
                                </div>
                                <div className="space-y-1.5 text-[11px] border-t border-slate-100 pt-2.5">
                                  <div className="flex justify-between"><span className="text-slate-400">MRN</span><span className="font-semibold text-slate-700 font-mono">{mrnShort}</span></div>
                                  <div className="flex justify-between"><span className="text-slate-400">Mobile</span><span className="font-semibold text-slate-700">{patient?.phone || '—'}</span></div>
                                  <div className="flex justify-between"><span className="text-slate-400">Type</span><span className="font-semibold text-slate-700">{apt.visitType === 'Follow-up' ? 'FOLLOW-UP' : 'NEW PATIENT'}</span></div>
                                  <div className="flex justify-between"><span className="text-slate-400">Visit No</span><span className="font-semibold text-slate-700">OP-{String(queueNo).padStart(3, '0')}</span></div>
                                  <div className="flex justify-between"><span className="text-slate-400">Visit Status</span><span className="font-semibold text-slate-700">{apt.status === 'Completed' ? 'closed' : 'open'}</span></div>
                                </div>
                              </div>

                              {/* Card 2: CONSULTATION */}
                              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs">
                                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-3">CONSULTATION</div>
                                <div className="space-y-2 text-[11px]">
                                  <div className="flex justify-between gap-2"><span className="text-slate-400">Consultant</span><span className="font-semibold text-slate-800 text-right truncate">{doctor ? `${doctor.firstName} ${doctor.lastName}` : '—'}</span></div>
                                  <div className="flex justify-between gap-2"><span className="text-slate-400">Department</span><span className="font-semibold text-slate-700 uppercase text-right">{dept?.name || '—'}</span></div>
                                  <div className="flex justify-between gap-2"><span className="text-slate-400">Unit</span><span className="font-semibold text-slate-700 text-right">{apt.paymentMode || 'CASH'}</span></div>
                                  <div className="flex justify-between gap-2"><span className="text-slate-400">Appt. Time</span><span className="font-bold text-[#0073d1] text-right">{formatApptTime(apt.time)}</span></div>
                                  <div className="flex justify-between gap-2"><span className="text-slate-400">Queue No</span><span className="font-bold text-slate-800 text-right">{queueNo}</span></div>
                                  <div className="flex justify-between gap-2"><span className="text-slate-400">Cons. Type</span><span className="font-semibold text-slate-700 text-right">{apt.visitType || 'New Visit'}</span></div>
                                </div>
                              </div>

                              {/* Card 3: STATUS & RESULTS */}
                              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs">
                                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-3">STATUS &amp; RESULTS</div>
                                <div className="space-y-2.5 text-[11px]">
                                  <div className="flex justify-between items-center">
                                    <span className="text-slate-400">Encounter</span>
                                    <span className="px-2 py-0.5 rounded border border-slate-300 text-slate-700 font-semibold">{statusLabel}</span>
                                  </div>
                                  <div className="flex justify-between items-center">
                                    <span className="text-slate-400">Policy ID</span>
                                    <span className="font-semibold text-slate-700">{patient?.policyNo || '—'}</span>
                                  </div>
                                  <div className="flex justify-between items-center">
                                    <span className="text-slate-400">Vital Sign</span>
                                    {latestVitals ? (
                                      <span className="text-emerald-600 font-semibold flex items-center gap-1">
                                        <span className="w-2 h-2 rounded-full bg-emerald-500" />
                                        BP {latestVitals.bpSystolic}/{latestVitals.bpDiastolic}
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); handleCaptureVitals(apt); }}
                                        className="text-slate-500 hover:text-[#0073d1] font-semibold flex items-center gap-1 cursor-pointer underline"
                                      >
                                        <span className="w-2 h-2 rounded-full bg-slate-300" />
                                        Capture Vitals
                                      </button>
                                    )}
                                  </div>
                                  <div className="flex justify-between items-center">
                                    <span className="text-slate-400">Pending Dues</span>
                                    {balance > 0 ? (
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); handleOpenPendingInvoices(apt.patientId, fullName); }}
                                        className="text-rose-600 hover:underline font-bold cursor-pointer"
                                      >
                                        {formatCurrency(balance)}
                                      </button>
                                    ) : (
                                      <span className="text-emerald-600 font-semibold">Clear</span>
                                    )}
                                  </div>
                                  {diagnosisText && (
                                    <div className="pt-1 border-t border-slate-100">
                                      <span className="text-slate-400 block mb-0.5">Diagnosis</span>
                                      <span className="text-slate-700 font-medium line-clamp-2">{diagnosisText}</span>
                                    </div>
                                  )}
                                </div>
                              </div>

                              {/* Card 4: QUICK ACTIONS */}
                              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs flex flex-col justify-between">
                                <div>
                                  <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-3">QUICK ACTIONS</div>
                                  <div className="grid grid-cols-2 gap-2">
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); handleSelectPatient(apt); }}
                                      className="h-9 rounded-lg bg-[#0073d1] hover:bg-[#005bb5] text-white font-semibold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                    >
                                      <ClipboardList className="w-3.5 h-3.5" /> Order
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); handleSelectPatient(apt); }}
                                      className="h-9 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 font-semibold text-xs flex items-center justify-center transition-colors cursor-pointer"
                                    >
                                      Clinical Details
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); handleSelectPatient(apt); }}
                                      className="h-9 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 font-semibold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                    >
                                      <FileText className="w-3.5 h-3.5 text-rose-500" /> Forms
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); handleOpenEMR(apt.patientId); }}
                                      className="h-9 rounded-lg bg-[#0073d1] hover:bg-[#005bb5] text-white font-semibold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                    >
                                      <Stethoscope className="w-3.5 h-3.5" /> EMR
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); handleSelectPatient(apt); }}
                                      className="h-9 rounded-lg bg-violet-50 hover:bg-violet-100 border border-violet-200 text-violet-700 font-bold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                    >
                                      <FlaskConical className="w-3.5 h-3.5" /> LAB
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); handleSelectPatient(apt); }}
                                      className="h-9 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-700 font-bold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                    >
                                      <Microscope className="w-3.5 h-3.5" /> RAD
                                    </button>
                                  </div>
                                </div>
                                <div className="text-[10px] text-slate-400 text-center mt-2.5">
                                  Encounter: {apt.date} {formatApptTime(apt.time)}
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Vitals Modal */}
      {showVitalsModal && selectedAppointment && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/60 backdrop-blur-md p-4">
              <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg overflow-hidden border border-slate-200 animate-in zoom-in-95 duration-200">
                  <div className="bg-slate-50/50 px-8 py-6 border-b border-slate-100 flex justify-between items-center">
                      <div>
                          <h3 className="text-xl font-bold text-slate-800 flex items-center gap-2.5">
                              <div className="p-2 bg-red-100 rounded-xl"><Activity className="w-5 h-5 text-red-600" /></div>
                              Capture Vitals
                          </h3>
                          <p className="text-xs text-slate-500 font-bold uppercase mt-1.5 tracking-wider">Patient: {patients.find(p => p.id === selectedAppointment.patientId)?.firstName} {patients.find(p => p.id === selectedAppointment.patientId)?.lastName}</p>
                      </div>
                      <button onClick={() => setShowVitalsModal(false)} className="p-2 hover:bg-white hover:shadow-sm rounded-xl transition-all text-slate-400 hover:text-slate-600 border border-transparent hover:border-slate-100">
                          <X className="w-6 h-6" />
                      </button>
                  </div>

                  <form onSubmit={submitVitals} className="p-8">
                      <div className="grid grid-cols-2 gap-6">
                          <div className="col-span-2 grid grid-cols-2 gap-4 bg-indigo-50/50 p-4 rounded-2xl border border-indigo-100 shadow-inner">
                              <div>
                                  <label className="text-[10px] font-bold text-indigo-400 uppercase tracking-widest pl-1">BP Systolic</label>
                                  <div className="flex items-center h-12 bg-white rounded-xl border border-indigo-200 mt-1 px-4 focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all shadow-sm">
                                    <input type="number" required className="w-full text-sm font-bold bg-transparent outline-none" placeholder="120"
                                        value={vitalsForm.bpSystolic} onChange={e => setVitalsForm({...vitalsForm, bpSystolic: e.target.value})}
                                    />
                                    <span className="text-[10px] font-bold text-slate-400 ml-2">mmHg</span>
                                  </div>
                              </div>
                              <div>
                                  <label className="text-[10px] font-bold text-indigo-400 uppercase tracking-widest pl-1">BP Diastolic</label>
                                  <div className="flex items-center h-12 bg-white rounded-xl border border-indigo-200 mt-1 px-4 focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all shadow-sm">
                                    <input type="number" required className="w-full text-sm font-bold bg-transparent outline-none" placeholder="80"
                                        value={vitalsForm.bpDiastolic} onChange={e => setVitalsForm({...vitalsForm, bpDiastolic: e.target.value})}
                                    />
                                    <span className="text-[10px] font-bold text-slate-400 ml-2">mmHg</span>
                                  </div>
                              </div>
                          </div>

                          <div>
                              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest pl-1">Temperature</label>
                              <div className="flex items-center h-12 bg-slate-50 border border-slate-200 rounded-xl mt-1 px-4 focus-within:bg-white focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
                                <input type="number" step="0.1" required className="w-full text-sm font-bold bg-transparent outline-none" placeholder="37.0"
                                    value={vitalsForm.temperature} onChange={e => setVitalsForm({...vitalsForm, temperature: e.target.value})}
                                />
                                <span className="text-[10px] font-bold text-slate-400 ml-2">°C</span>
                              </div>
                          </div>

                          <div>
                              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest pl-1">Pulse Rate</label>
                              <div className="flex items-center h-12 bg-slate-50 border border-slate-200 rounded-xl mt-1 px-4 focus-within:bg-white focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
                                <input type="number" required className="w-full text-sm font-bold bg-transparent outline-none" placeholder="72"
                                    value={vitalsForm.pulse} onChange={e => setVitalsForm({...vitalsForm, pulse: e.target.value})}
                                />
                                <span className="text-[10px] font-bold text-slate-400 ml-2">bpm</span>
                              </div>
                          </div>

                          <div>
                              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest pl-1">SpO2 Level</label>
                              <div className="flex items-center h-12 bg-slate-50 border border-slate-200 rounded-xl mt-1 px-4 focus-within:bg-white focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
                                <input type="number" required className="w-full text-sm font-bold bg-transparent outline-none" placeholder="98"
                                    value={vitalsForm.spo2} onChange={e => setVitalsForm({...vitalsForm, spo2: e.target.value})}
                                />
                                <span className="text-[10px] font-bold text-slate-400 ml-2">%</span>
                              </div>
                          </div>

                          <div className="col-span-1 grid grid-cols-2 gap-3">
                               <div>
                                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest pl-1">Height</label>
                                  <input type="number" className="w-full h-12 bg-slate-50 border border-slate-200 rounded-xl mt-1 px-4 text-sm font-bold outline-none focus:bg-white focus:ring-2 focus:ring-indigo-500/20 transition-all" placeholder="cm"
                                      value={vitalsForm.height} onChange={e => setVitalsForm({...vitalsForm, height: e.target.value})}
                                  />
                              </div>
                              <div>
                                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest pl-1">Weight</label>
                                  <input type="number" className="w-full h-12 bg-slate-50 border border-slate-200 rounded-xl mt-1 px-4 text-sm font-bold outline-none focus:bg-white focus:ring-2 focus:ring-indigo-500/20 transition-all" placeholder="kg"
                                      value={vitalsForm.weight} onChange={e => setVitalsForm({...vitalsForm, weight: e.target.value})}
                                  />
                              </div>
                          </div>

                          <div className="col-span-2 pt-6 flex gap-4">
                              <button type="button" onClick={() => setShowVitalsModal(false)} className="flex-1 h-12 rounded-2xl border border-slate-200 text-slate-600 font-bold hover:bg-slate-50 transition-all active:scale-95">Discard</button>
                              <button type="submit" className="flex-1 h-12 bg-indigo-600 text-white rounded-2xl font-bold hover:bg-indigo-700 shadow-xl shadow-indigo-100 transition-all active:scale-95">Save Vitals</button>
                          </div>
                      </div>
                  </form>
              </div>
          </div>
      )}

      {/* EMR Modal */}
      {showEMR && emrPatientId && (
          <EMRModal patientId={emrPatientId} onClose={() => setShowEMR(false)} />
      )}
    </div>
  );
};