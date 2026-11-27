import { createHmac, timingSafeEqual } from 'node:crypto';
// backend/src/controllers/webhookController.ts

import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import {
  appointmentServiceOptions,
  appointmentTimeOptions,
  extractPatientName,
  generateBotReply,
  getKenyaGreeting,
  getServicePrice,
  isUsablePatientName,
  isConversationStale,
  isHumanSupportRequest,
  parseAppointmentRequest,
  appointmentConversationState,
  resetPatientSession,
  updateAppointmentConversation,
} from '../services/aiBotService';
import {
  sendWhatsAppMessage,
  type WhatsAppInteractiveMessage as WhatsAppInteractivePayload,
  WhatsAppApiError,
} from '../services/whatsappService';
import {
  APPOINTMENT_MANAGER_WHATSAPP_NUMBER,
  sendAppointmentNotification,
} from '../services/appointmentNotification';

/* ==========================================================================
   WHATSAPP WEBHOOK TYPES
   ========================================================================== */

type WhatsAppTextMessage = {
  body?: string;
};

type WhatsAppButtonMessage = {
  text?: string;
  payload?: string;
};

type WhatsAppInteractiveMessage = {
  type?: string;
  button_reply?: {
    id?: string;
    title?: string;
  };
  list_reply?: {
    id?: string;
    title?: string;
    description?: string;
  };
};

type WhatsAppImageMessage = {
  id?: string;
  mime_type?: string;
  caption?: string;
};

type WhatsAppDocumentMessage = {
  id?: string;
  mime_type?: string;
  filename?: string;
  caption?: string;
};

type WhatsAppAudioMessage = {
  id?: string;
  mime_type?: string;
};

type WhatsAppVideoMessage = {
  id?: string;
  mime_type?: string;
  caption?: string;
};

type WhatsAppLocationMessage = {
  latitude?: number;
  longitude?: number;
  name?: string;
  address?: string;
};

type WhatsAppIncomingMessage = {
  from?: string;
  id?: string;
  timestamp?: string;
  type?: string;

  text?: WhatsAppTextMessage;
  button?: WhatsAppButtonMessage;
  interactive?: WhatsAppInteractiveMessage;
  image?: WhatsAppImageMessage;
  document?: WhatsAppDocumentMessage;
  audio?: WhatsAppAudioMessage;
  video?: WhatsAppVideoMessage;
  location?: WhatsAppLocationMessage;
};

type WhatsAppContact = {
  wa_id?: string;
  profile?: {
    name?: string;
  };
};

type WhatsAppMessageStatus = {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;

  errors?: Array<{
    code?: number;
    title?: string;
    message?: string;
    error_data?: {
      details?: string;
    };
  }>;
};

type WhatsAppWebhookValue = {
  messaging_product?: string;

  metadata?: {
    display_phone_number?: string;
    phone_number_id?: string;
  };

  contacts?: WhatsAppContact[];
  messages?: WhatsAppIncomingMessage[];
  statuses?: WhatsAppMessageStatus[];
};

type WhatsAppWebhookPayload = {
  object?: string;

  entry?: Array<{
    id?: string;

    changes?: Array<{
      field?: string;
      value?: WhatsAppWebhookValue;
    }>;
  }>;
};

/* ==========================================================================
   HELPERS
   ========================================================================== */

/**
 * Converts a phone number into digits only.
 *
 * Examples:
 * +254 712 345 678 -> 254712345678
 * 254712345678      -> 254712345678
 */
function normalizePhoneNumber(phoneNumber: string): string {
  return phoneNumber.replace(/\D/g, '');
}

async function getLastInteractionHours(
  patientId: string,
): Promise<number> {
  const lastMessage = await prisma.messageLog.findFirst({
    where: {
      patientId,
    },
    orderBy: {
      timestamp: 'desc',
    },
    select: {
      timestamp: true,
    },
  });

  if (!lastMessage?.timestamp) {
    return Number.POSITIVE_INFINITY;
  }

  const diffMs = Date.now() - new Date(lastMessage.timestamp).getTime();
  return diffMs / (1000 * 60 * 60);
}

async function getLastAgentInteractionHours(
  patientId: string,
): Promise<number> {
  const [lastAgentMessage, patient] = await Promise.all([
    prisma.messageLog.findFirst({
      where: { patientId, sender: 'AGENT' },
      orderBy: { timestamp: 'desc' },
      select: { timestamp: true },
    }),
    prisma.patient.findUnique({
      where: { id: patientId },
      select: { agentLastActiveAt: true },
    }),
  ]);

  const activityTimes = [
    lastAgentMessage?.timestamp,
    patient?.agentLastActiveAt,
  ]
    .filter((value): value is Date => Boolean(value))
    .map((value) => new Date(value).getTime());

  const lastAgentActivity = activityTimes.length
    ? new Date(Math.max(...activityTimes))
    : null;

  if (!lastAgentActivity) {
    // Legacy assignments created before agentLastActiveAt was added do not
    // have a reliable inactivity start, so let the bot continue safely.
    return 0;
  }

  return (Date.now() - lastAgentActivity.getTime()) /
    (1000 * 60 * 60);
}

const AGENT_INACTIVITY_TIMEOUT_MINUTES = 10;

function isAppointmentLookupRequest(message: string): boolean {
  if (isNewBookingRequest(message) || isRescheduleRequest(message) || isCancellationRequest(message) || isAvailableAppointmentsRequest(message)) return false;

  return /\b(my|our|the)\b.*\b(appointment|appointments|booking|bookings|visit|visits)\b/i.test(message) ||
    /\b(appointment|appointments|booking|bookings|visit|visits)\b.*\b(details|status|when|date|time|schedule|scheduled|confirm|check|see)\b/i.test(message) ||
    /\b(appointment history|my appointment history|show my appointment history|show my appointments|my appointments|upcoming appointments|scheduled appointments)\b/i.test(message) ||
    /\b(reschedule|rebook|change my appointment|change appointment|move my appointment|reschedule my appointment)\b/i.test(message) ||
    /\b(available appointment|available appointments|next available slot|available slots|next available appointment)\b/i.test(message) ||
    /\b(when|where|what time)\b.*\b(appointment|visit|doctor|clinic)\b/i.test(message) ||
    /\b(scheduled|upcoming|confirmed)\b.*\b(appointment|visit|booking)\b/i.test(message);
}

function isNewBookingRequest(message: string): boolean {
  return /\b(?:book|booke|make|do|schedule|reserve|arrange|set\s+up)\s+(?:an?\s+)?(?:appointment|booking|visit|consultation|slot)\b/i.test(message) ||
    /\bappointment\s+please\b/i.test(message) ||
    /\b(?:book|booke)\s+(?:an?\s+)?new\s+appointment\b/i.test(message) ||
    /\b(?:can|could|would)\s+i\s+(?:book|booke|make|do|schedule|reserve|arrange|set\s+up)\b/i.test(message) ||
    /\b(?:help|guide|assist)\s+me\s+(?:to\s+)?(?:book|booke|make|do|schedule|reserve|arrange|set\s+up)\b/i.test(message) ||
    /\b(?:i|we)\s+(?:need|want|would\s+like)\s+(?:an?\s+)?(?:appointment|booking|visit|consultation|slot)\b/i.test(message) ||
    /\b(?:see|book|schedule|get|talk to)\s+(?:a\s+)?(?:doctor|specialist|clinic)\b/i.test(message) ||
    /\b(?:see|book|talk to|get)\s+(?:dr\.?|doctor)\s+[a-z][a-z.'-]+\b/i.test(message) ||
    /\b(?:schedule|book)\s+me\b/i.test(message) ||
    /\b(?:i|we)\s+(?:want|need|would\s+like)\s+to\s+(?:schedule|arrange|book|make|do)\b/i.test(message) ||
    /\b(?:can|could|would)\s+i\s+(?:make|do|schedule|arrange)\b/i.test(message) ||
    /\bcan\s+i\s+come\s+in\b/i.test(message) ||
    /\bwhen\s+can\s+i\s+(?:come|visit)\b/i.test(message) ||
    /\b(?:i|we)\s+need\s+to\s+see\s+the\s+doctor\b/i.test(message) ||
    /\b(?:can|could|would)\s+i\s+(?:get|have)\s+(?:a\s+)?consultation\b/i.test(message) ||
    /\b(?:help|please help)\s+(?:me|us)\s+(?:make|do|schedule|arrange)\b/i.test(message) ||
    /\b(?:book|make|schedule|arrange)\s+(?:for me|me)\b/i.test(message) ||
    /\b(?:can|could|would)\s+you\s+(?:book|make|schedule|arrange)\b/i.test(message) ||
    /\b(?:can|could|would)\s+i\s+get\s+(?:an?\s+)?(?:appointment|booking|slot|doctor)\b/i.test(message) ||
    /^(?:appointment|new appointment|appointment please|help appointment|need appointment)$/i.test(message.trim());
}

function isAppointmentHistoryRequest(message: string): boolean {
  return /\b(?:can i get|show|view|check|what is)\s+(?:my\s+)?(?:appointment|booking)\s+(?:history|records?)\b/i.test(message) ||
    /\b(?:show my appointment history|appointment history|my appointment history|my booking history|show my appointments|my appointments|upcoming appointments|scheduled appointments)\b/i.test(message);
}

function isRescheduleRequest(message: string): boolean {
  return /\b(reschedule my appointment|reschedule appointment|reschedule it|need to reschedule|change my appointment|change appointment|change it|move my appointment|rescheduling|rebook|rebooking)\b/i.test(message);
}

function isCancellationRequest(message: string): boolean {
  return /\b(?:cancel|cancelled|cancelling|remove|drop)\b.*\b(?:appointment|booking|visit|it)\b/i.test(message) ||
    /^cancel(?:\s+my)?$/i.test(message.trim());
}

function isAvailableAppointmentsRequest(message: string): boolean {
  return /\b(available appointment|available appointments|next available slot|available slots|next available appointment|open slots|what slots are free|when can i get an appointment|is there an opening|do you have any free slots|any slot available|slot available)\b/i.test(message);
}

function formatKenyaDateTime(date: Date): string {
  return new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(date);
}

async function getAppointmentLookupReply(
  patientId: string,
  patientName: string,
  message: string,
): Promise<string | null> {
  if (!isAppointmentLookupRequest(message)) return null;

  const appointments = await prisma.appointment.findMany({
    where: {
      patientId,
      status: { not: 'CANCELLED' },
    },
    orderBy: { slotTime: 'asc' },
    take: 5,
  });

  if (!appointments.length) {
    return `${patientName}, I could not find an upcoming appointment under this WhatsApp number. Would you like to book one? Please send the date, time, and department, for example: tomorrow at 9am in Maternity.`;
  }

  const details = appointments.map((appointment, index) => [
    `${index + 1}. ${formatKenyaDateTime(appointment.slotTime)}`,
    `Department: ${appointment.specialty}`,
    `Doctor: ${appointment.doctorName}`,
    `Status: ${appointment.status}`,
    `Reference: ${appointment.id.slice(0, 8)}`,
  ].join('\n')).join('\n\n');

  const header = isAppointmentHistoryRequest(message)
    ? `${getKenyaGreeting()}, ${patientName}. Here are your recent appointment records:\n\n`
    : `${getKenyaGreeting()}, ${patientName}. Here are your upcoming appointment details:\n\n`;

  return `${header}${details}\n\nWhat would you like to do next: keep this appointment, reschedule it, book another one, or speak with staff?`;
}

async function getAvailableAppointmentOptionsReply(
  patientName: string,
  message: string,
): Promise<string | null> {
  if (!isAvailableAppointmentsRequest(message)) return null;

  return `${patientName}, I can't check live appointment availability or clinician schedules here. Please call Winston Medical Centre on 0726 244040 or 0708 130100 to confirm. You can also send your preferred service, date, and time as an appointment request; the hospital team will confirm it.`;
}

async function handleAppointmentReschedule(
  patientId: string,
  patientName: string,
  message: string,
): Promise<string | null> {
  if (!isRescheduleRequest(message)) return null;

  const existingAppointment = await prisma.appointment.findFirst({
    where: {
      patientId,
      status: { not: 'CANCELLED' },
    },
    orderBy: { slotTime: 'desc' },
  });

  if (!existingAppointment) {
    return `${patientName}, I could not find an appointment to reschedule. Please tell me the department, date, and time you want to book instead.`;
  }

  const parsed = parseAppointmentRequest(message);

  if (!parsed.date || !parsed.time) {
    return `${patientName}, I can help reschedule. Please tell me the new date and time for your ${existingAppointment.specialty} appointment.`;
  }

  const updatedDate = parseAppointmentDate(parsed.date, parsed.time);
  if (updatedDate.getTime() <= Date.now()) {
    return `${patientName}, that time has already passed. Please choose a future time for your appointment.`;
  }
  const updatedDepartment = parsed.department || existingAppointment.specialty;

  const updatedAppointment = await prisma.appointment.update({
    where: { id: existingAppointment.id },
    data: {
      specialty: updatedDepartment,
      slotTime: updatedDate,
      servicePrice: getServicePrice(updatedDepartment) ?? existingAppointment.servicePrice,
      consultationFee: getServicePrice(updatedDepartment) ?? existingAppointment.consultationFee,
      status: 'PENDING',
    },
  });

  return `${patientName}, your reschedule request has been sent to the Winston Medical Centre team. Availability is not confirmed yet.\n\nService: ${updatedAppointment.specialty}\nPreferred date and time: ${formatKenyaDateTime(updatedAppointment.slotTime)}\nStatus: ${updatedAppointment.status}\nReference: ${updatedAppointment.id.slice(0, 8)}\n\nThe team will contact you to confirm the updated appointment.`;
}

async function handleAppointmentCancellation(
  patientId: string,
  patientName: string,
  message: string,
): Promise<string | null> {
  if (!isCancellationRequest(message)) return null;

  const existingAppointment = await prisma.appointment.findFirst({
    where: {
      patientId,
      status: { not: 'CANCELLED' },
    },
    orderBy: { slotTime: 'asc' },
  });

  if (!existingAppointment) {
    return `${patientName}, I could not find an active appointment to cancel. You can book a new appointment whenever you are ready.`;
  }

  const cancelledAppointment = await prisma.appointment.update({
    where: { id: existingAppointment.id },
    data: { status: 'CANCELLED' },
  });

  return `${patientName}, your appointment has been cancelled successfully.\n\nDepartment: ${cancelledAppointment.specialty}\nDate: ${formatKenyaDateTime(cancelledAppointment.slotTime)}\nReference: ${cancelledAppointment.id.slice(0, 8)}\n\nYou can book a new appointment whenever you are ready.`;
}

function getKenyaTimeParts(date = new Date()): { date: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { date: `${values.year}-${values.month}-${values.day}` };
}

function parseAppointmentDate(dateText: string, timeText: string): Date {
  const normalizedDate = dateText.toLowerCase();
  const normalizedTime = timeText.toLowerCase();

  const kenyaNow = getKenyaTimeParts();
  const [year, month, day] = kenyaNow.date.split('-').map(Number);
  const dateOnly = new Date(Date.UTC(year, month - 1, day));

  const timeMatch = normalizedTime.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  const parsedHour = timeMatch ? Number(timeMatch[1]) : 9;
  const parsedMinute = timeMatch && timeMatch[2] ? Number(timeMatch[2]) : 0;
  let hour = parsedHour;
  const meridiem = timeMatch?.[3]?.toLowerCase();

  if (meridiem === 'pm' && hour < 12) {
    hour += 12;
  }
  if (meridiem === 'am' && hour === 12) {
    hour = 0;
  }

  if (normalizedDate.includes('today')) {
    return new Date(Date.UTC(year, month - 1, day, hour - 3, parsedMinute));
  }

  if (normalizedDate.includes('tomorrow')) {
    dateOnly.setUTCDate(dateOnly.getUTCDate() + 1);
    return new Date(Date.UTC(dateOnly.getUTCFullYear(), dateOnly.getUTCMonth(), dateOnly.getUTCDate(), hour - 3, parsedMinute));
  }

  const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const weekdayIndex = weekdays.findIndex((day) => normalizedDate.includes(day));
  if (weekdayIndex >= 0) {
    const currentIndex = dateOnly.getUTCDay();
    const daysUntil = (weekdayIndex - currentIndex + 7) % 7 || 7;
    dateOnly.setUTCDate(dateOnly.getUTCDate() + daysUntil);
    return new Date(Date.UTC(dateOnly.getUTCFullYear(), dateOnly.getUTCMonth(), dateOnly.getUTCDate(), hour - 3, parsedMinute));
  }

  if (normalizedDate.includes('next week')) {
    dateOnly.setUTCDate(dateOnly.getUTCDate() + 7);
    return new Date(Date.UTC(dateOnly.getUTCFullYear(), dateOnly.getUTCMonth(), dateOnly.getUTCDate(), hour - 3, parsedMinute));
  }

  const directDate = new Date(normalizedDate);
  if (!Number.isNaN(directDate.getTime())) {
    return new Date(Date.UTC(directDate.getFullYear(), directDate.getMonth(), directDate.getDate(), hour - 3, parsedMinute));
  }

  return new Date(Date.UTC(year, month - 1, day, hour - 3, parsedMinute));
}

function buildAppointmentInteractive(
  prompt: string,
  appointmentState: {
    date?: string;
    time?: string;
    department?: string;
    awaitingConfirmation?: boolean;
  },
): WhatsAppInteractivePayload | undefined {
  if (appointmentState.awaitingConfirmation) {
    return {
      type: 'button',
      body: { text: prompt },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'appointment_confirm', title: 'Confirm' } },
          { type: 'reply', reply: { id: 'appointment_change', title: 'Change details' } },
        ],
      },
    };
  }

  if (!appointmentState.department) {
    const prioritizedServices = [
      'Dermatologist',
      'Gynecology',
      'General Consultation',
      'Antenatal Clinic',
      'General Outpatient Care',
      'Paediatrician',
      'Pediatric Clinic',
      'Physiotherapy',
      'Ultrasound Services',
      'Well Baby Clinic',
      ...appointmentServiceOptions,
    ];
    const orderedServices = [...new Set(prioritizedServices)]
      .filter((service) => appointmentServiceOptions.includes(service));
    const rows = orderedServices.slice(0, 10).map((service) => ({
      id: `service_${service.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      title: (service === 'Dermatologist' ? 'Dermatology' : service).slice(0, 24),
    }));
    const serviceList = orderedServices
      .map((service, index) => `${index + 1}. ${service === 'Dermatologist' ? 'Dermatology' : service}`)
      .join('\n');

    return {
      type: 'list',
      body: {
        text: `${prompt}\n\nAll hospital services:\n${serviceList}\n\nYou can choose from the first options below or type any service name exactly.`,
      },
      action: {
        button: 'Choose a service',
        sections: [{
          title: 'Hospital services',
          rows,
        }],
      },
    };
  }

  if (!appointmentState.date) {
    return {
      type: 'list',
      body: { text: prompt },
      action: {
        button: 'Choose a date',
        sections: [{
          title: 'Appointment date',
          rows: [
            { id: 'date_today', title: 'Today' },
            { id: 'date_tomorrow', title: 'Tomorrow' },
            { id: 'date_next_week', title: 'Next week' },
          ],
        }],
      },
    };
  }

  if (!appointmentState.time) {
    const availableTimes = appointmentTimeOptions.map(({ label }) => label).join(', ');
    return {
      type: 'list',
      body: {
        text: appointmentState.date && appointmentState.department
          ? `${prompt}\n\nChoose one of the listed times below or reply with a time.`
          : `${prompt}\n\nAvailable appointment times from 8:00 AM to 5:00 PM: ${availableTimes}.`,
      },
      action: {
        button: 'Choose a time',
        sections: [{
          title: 'Preferred appointment time',
          rows: appointmentTimeOptions.map(({ id, label }) => ({
            id,
            title: label,
          })),
        }],
      },
    };
  }

  return undefined;
}

function buildPatientMenu(): WhatsAppInteractivePayload {
  return {
    type: 'list',
    body: {
      text: 'Welcome to Winston Medical Centre. Choose an option below:\n\n1️⃣ Book an Appointment\n2️⃣ View My Appointments\n3️⃣ Reschedule Appointment\n4️⃣ Cancel Appointment\n5️⃣ Talk to a Doctor/Clinic',
    },
    action: {
      button: 'Open hospital menu',
      sections: [{
        title: 'How can we help?',
        rows: [
          { id: 'menu_appointments', title: '1. Book an Appointment', description: 'Choose service, date and time' },
          { id: 'menu_scheduled', title: 'My appointments', description: 'View scheduled appointments' },
          { id: 'menu_reschedule', title: 'Reschedule appointment', description: 'Choose a new date and time' },
          { id: 'menu_cancel', title: 'Cancel appointment', description: 'Cancel an active appointment' },
          { id: 'menu_doctor', title: 'Talk to a Doctor/Clinic', description: 'Request doctor or clinic support' },
        ],
      }],
    },
  };
}

function buildKnowledgeMenu(): WhatsAppInteractivePayload {
  return {
    type: 'list',
    body: { text: 'Choose a topic for information about Winston Medical Centre.' },
    action: {
      button: 'Choose a topic',
      sections: [{
        title: 'Hospital information',
        rows: [
          { id: 'menu_services', title: 'Services', description: 'Clinical and support services' },
          { id: 'menu_departments', title: 'Departments', description: 'Department information' },
          { id: 'menu_specialists', title: 'Specialist clinics', description: 'Specialist care options' },
          { id: 'menu_locations', title: 'Locations', description: 'Branches and contacts' },
          { id: 'menu_prices', title: 'Prices', description: 'Procedures and fees' },
          { id: 'menu_insurance', title: 'Insurance', description: 'Check plan eligibility' },
          { id: 'menu_about', title: 'About Winston', description: 'Mission, values and leadership' },
          { id: 'menu_human', title: 'Speak to staff', description: 'Request human help' },
        ],
      }],
    },
  };
}

function normalizeInteractiveSelection(message: string): string {
  const selections: Record<string, string> = {
    menu_appointments: 'start appointment booking',
    menu_scheduled: 'show my scheduled appointments',
    menu_reschedule: 'reschedule it',
    menu_cancel: 'cancel my appointment',
    menu_doctor: 'I want to speak to a human staff member',
    menu_services: 'show our services',
    menu_departments: 'show our departments',
    menu_specialists: 'show our specialist clinics',
    menu_locations: 'show our locations and contacts',
    menu_prices: 'show prices and fees',
    menu_insurance: 'show SHA and insurance',
    menu_about: 'show hospital information',
    menu_human: 'I want to speak to a human staff member',
    appointment_confirm: 'confirm',
    appointment_change: 'change details',
    date_today: 'today',
    date_tomorrow: 'tomorrow',
    date_next_week: 'next week',
  };

  if (selections[message]) return selections[message];

  if (message.startsWith('time_')) {
    return message.slice('time_'.length).replaceAll('_', ' ');
  }

  if (message.startsWith('service_')) {
    return message.slice('service_'.length).replaceAll('_', ' ');
  }

  return message;
}

async function sendBotReply(
  patient: {
    id: string;
    phoneNumber: string;
    fullName?: string | null;
    chatStatus?: string;
    nameWasJustCaptured?: boolean;
  },
  incomingMessage: string,
): Promise<void> {
  const effectiveMessage = normalizeInteractiveSelection(incomingMessage);
  const patientName = (isUsablePatientName(patient.fullName)
    ? patient.fullName
    : extractPatientName(effectiveMessage)) || 'Patient';
  const priorAppointmentState = appointmentConversationState.get(patient.id);
  const isConfirmationReply = /^(confirm|yes|y|correct|submit|appointment_confirm)$/i.test(effectiveMessage.trim());
  const isChangeReply = /^(no|change|change details|edit|appointment_change)$/i.test(effectiveMessage.trim());
  const restartBooking = Boolean(priorAppointmentState?.completed && isChangeReply);
  const bookingIntent = isNewBookingRequest(effectiveMessage) || restartBooking;
  const isPricingQuestion = /\b(how much|price|prices|cost|costs|fee|fees|charge|charges|pricing)\b/i.test(effectiveMessage);
  const hasPatientName = patientName !== 'Patient';
  const appointmentDetails = parseAppointmentRequest(effectiveMessage);
  const nameWasJustCaptured = patient.nameWasJustCaptured === true;

  if (bookingIntent) {
    resetPatientSession(patient.id);
  }

  if (
    appointmentConversationState.has(patient.id) &&
    !bookingIntent &&
    !isPricingQuestion &&
    !isConfirmationReply &&
    !appointmentDetails.date &&
    !appointmentDetails.time &&
    !appointmentDetails.department
  ) {
    appointmentConversationState.delete(patient.id);
  }

  if (patient.chatStatus === 'AGENT_ACTIVE') {
    const hoursSinceAgentMessage = await getLastAgentInteractionHours(patient.id);

    if (!Number.isFinite(hoursSinceAgentMessage) || hoursSinceAgentMessage < AGENT_INACTIVITY_TIMEOUT_MINUTES / 60) {
      console.info('[WhatsApp Bot Suppressed] Chat is assigned to staff.', {
        patientId: patient.id,
        hoursSinceAgentMessage,
        inactivityTimeoutMinutes: AGENT_INACTIVITY_TIMEOUT_MINUTES,
      });
      return;
    }

    await prisma.patient.update({
      where: { id: patient.id },
      data: {
        chatStatus: 'BOT',
        assignedTo: null,
        agentLastActiveAt: null,
      },
    });

    patient = {
      ...patient,
      chatStatus: 'BOT',
    };

    console.info('[WhatsApp Bot Resumed] Agent conversation inactive.', {
      patientId: patient.id,
      inactivityTimeoutMinutes: AGENT_INACTIVITY_TIMEOUT_MINUTES,
    });
  }

  if (nameWasJustCaptured) {
    const menu = buildPatientMenu();
    await sendWhatsAppMessage({ recipientPhone: patient.phoneNumber, interactive: menu });
    await prisma.messageLog.create({
      data: {
        patientId: patient.id,
        sender: 'BOT',
        body: menu.body.text,
        timestamp: new Date(),
      },
    });
    return;
  }

  if (effectiveMessage === 'show our services' || effectiveMessage === 'show our departments' || effectiveMessage === 'show our specialist clinics' || effectiveMessage === 'show prices and fees' || effectiveMessage === 'show SHA and insurance' || effectiveMessage === 'show hospital information') {
    const menu = buildKnowledgeMenu();
    await sendWhatsAppMessage({ recipientPhone: patient.phoneNumber, interactive: menu });
    return;
  }

  if (isHumanSupportRequest(effectiveMessage) && !bookingIntent) {
    const humanReply = hasPatientName
      ? `Thanks, ${patientName}. I have asked our staff to help you. Please briefly describe what you need, and a staff member will introduce themselves here shortly.`
      : 'I can connect you with a human staff member. Before I send the request, please reply with your full name and briefly tell me what you need help with.';

    if (hasPatientName) {
      await prisma.patient.update({
        where: { id: patient.id },
        data: { chatStatus: 'PENDING_AGENT' },
      });
    }

    try {
      await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: humanReply,
      });

      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: humanReply,
          timestamp: new Date(),
        },
      });
    } catch (error) {
      console.error('[WhatsApp Human Handoff Reply Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
    }

    return;
  }

  const appointmentLookupReply = hasPatientName
    ? await getAppointmentLookupReply(
        patient.id,
        patientName,
        effectiveMessage,
      )
    : null;

  if (appointmentLookupReply) {
    try {
      const whatsappResult = await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: appointmentLookupReply,
      });

      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: appointmentLookupReply,
          timestamp: new Date(),
        },
      });

      console.info('[WhatsApp Appointment Lookup Reply Sent]', {
        patientId: patient.id,
        messageId: whatsappResult.messageId,
      });
    } catch (error) {
      console.error('[WhatsApp Appointment Lookup Reply Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
    }

    return;
  }

  const availableSlotsReply = hasPatientName
    ? await getAvailableAppointmentOptionsReply(patientName, effectiveMessage)
    : null;

  if (availableSlotsReply) {
    try {
      const whatsappResult = await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: availableSlotsReply,
      });

      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: availableSlotsReply,
          timestamp: new Date(),
        },
      });

      console.info('[WhatsApp Available Slots Reply Sent]', {
        patientId: patient.id,
        messageId: whatsappResult.messageId,
      });
    } catch (error) {
      console.error('[WhatsApp Available Slots Reply Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
    }

    return;
  }

  const cancellationReply = hasPatientName
    ? await handleAppointmentCancellation(patient.id, patientName, effectiveMessage)
    : null;

  if (cancellationReply) {
    try {
      await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: cancellationReply,
      });
      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: cancellationReply,
          timestamp: new Date(),
        },
      });
    } catch (error) {
      console.error('[WhatsApp Cancellation Reply Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
    }
    return;
  }

  const rescheduleReply = hasPatientName
    ? await handleAppointmentReschedule(patient.id, patientName, effectiveMessage)
    : null;

  if (rescheduleReply) {
    try {
      const whatsappResult = await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: rescheduleReply,
      });

      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: rescheduleReply,
          timestamp: new Date(),
        },
      });

      console.info('[WhatsApp Reschedule Reply Sent]', {
        patientId: patient.id,
        messageId: whatsappResult.messageId,
      });
    } catch (error) {
      console.error('[WhatsApp Reschedule Reply Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
    }

    return;
  }

  if (hasPatientName && appointmentConversationState.has(patient.id) && isPricingQuestion) {
    const replyText = generateBotReply({
      patientName,
      message: effectiveMessage,
    });

    try {
      const whatsappResult = await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: replyText,
      });

      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: replyText,
          timestamp: new Date(),
        },
      });

      console.info('[WhatsApp Appointment Pricing Reply Sent]', {
        patientId: patient.id,
        messageId: whatsappResult.messageId,
      });
    } catch (error) {
      console.error('[WhatsApp Appointment Pricing Reply Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
    }

    return;
  }

  if (hasPatientName && (bookingIntent || appointmentConversationState.has(patient.id))) {
    const appointmentState = updateAppointmentConversation(patient.id, patientName, effectiveMessage);

    if (!appointmentState.completed) {
      const replyText = appointmentState.prompt;
      const interactive = buildAppointmentInteractive(replyText, {
        ...appointmentState.data,
        awaitingConfirmation: appointmentState.awaitingConfirmation,
      });

      try {
        if (interactive) {
          await sendWhatsAppMessage({
            recipientPhone: patient.phoneNumber,
            interactive,
          });
        } else {
          await sendWhatsAppMessage({
            recipientPhone: patient.phoneNumber,
            messageText: replyText,
          });
        }

        await prisma.messageLog.create({
          data: {
            patientId: patient.id,
            sender: 'BOT',
            body: interactive?.type === 'list' ? interactive.body.text : replyText,
            timestamp: new Date(),
          },
        });

        console.info('[WhatsApp Appointment Prompt Sent]', {
          patientId: patient.id,
          prompt: replyText,
        });
      } catch (error) {
        console.error('[WhatsApp Appointment Prompt Failed]', {
          patientId: patient.id,
          error: error instanceof Error ? error.message : error,
        });

        if (interactive) {
          try {
            const fallbackResult = await sendWhatsAppMessage({
              recipientPhone: patient.phoneNumber,
              messageText: replyText,
            });

            await prisma.messageLog.create({
              data: {
                patientId: patient.id,
                sender: 'BOT',
                body: replyText,
                timestamp: new Date(),
              },
            });

            console.info('[WhatsApp Appointment Prompt Text Fallback Sent]', {
              patientId: patient.id,
              messageId: fallbackResult.messageId,
            });
          } catch (fallbackError) {
            console.error('[WhatsApp Appointment Prompt Text Fallback Failed]', {
              patientId: patient.id,
              error: fallbackError instanceof Error ? fallbackError.message : fallbackError,
            });
          }
        }
      }

      return;
    }

    if (appointmentState.awaitingConfirmation && !isConfirmationReply) {
      const replyText = appointmentState.prompt;
      const interactive = buildAppointmentInteractive(replyText, {
        ...appointmentState.data,
        awaitingConfirmation: true,
      });

      try {
        if (interactive) {
          await sendWhatsAppMessage({
            recipientPhone: patient.phoneNumber,
            interactive,
          });
        } else {
          await sendWhatsAppMessage({
            recipientPhone: patient.phoneNumber,
            messageText: replyText,
          });
        }

        await prisma.messageLog.create({
          data: {
            patientId: patient.id,
            sender: 'BOT',
            body: replyText,
            timestamp: new Date(),
          },
        });
      } catch (error) {
        console.error('[WhatsApp Appointment Confirmation Prompt Failed]', {
          patientId: patient.id,
          error: error instanceof Error ? error.message : error,
        });
      }

      return;
    }

    const { date, time, department } = appointmentState.data!;

    if (!date || !time || !department) {
      return;
    }

    const slotTime = parseAppointmentDate(date, time);

    if (slotTime.getTime() <= Date.now()) {
      const pastTimeReply = `${patientName}, that appointment time has already passed. Please choose a future time so I can complete the booking.`;

      try {
        await sendWhatsAppMessage({
          recipientPhone: patient.phoneNumber,
          messageText: pastTimeReply,
        });
        await prisma.messageLog.create({
          data: {
            patientId: patient.id,
            sender: 'BOT',
            body: pastTimeReply,
            timestamp: new Date(),
          },
        });
      } catch (error) {
        console.error('[WhatsApp Past Appointment Reply Failed]', {
          patientId: patient.id,
          error: error instanceof Error ? error.message : error,
        });
      }

      return;
    }

    try {
      const appointment = await prisma.appointment.create({
        data: {
          patientId: patient.id,
          doctorName: 'To be assigned',
          specialty: department,
          servicePrice: getServicePrice(department) ?? 'To be confirmed',
          consultationFee: getServicePrice(department) ?? 'To be confirmed',
          slotTime,
          status: 'PENDING',
        },
      });
      resetPatientSession(patient.id);

      try {
        const notification = await sendAppointmentNotification({
          ...appointment,
          patient: {
            fullName: patientName,
            phoneNumber: patient.phoneNumber,
          },
        });
        console.info('[WhatsApp Appointment Notification Accepted]', {
          appointmentId: appointment.id,
          messageId: notification.messageId,
          simulated: notification.simulated,
        });
      } catch (error) {
        console.error('[WhatsApp Appointment Notification Failed]', {
          appointmentId: appointment.id,
          recipientPhone: APPOINTMENT_MANAGER_WHATSAPP_NUMBER,
          error: error instanceof Error ? error.message : error,
        });
      }

      const listedFee = getServicePrice(department);
      const confirmationText = [
        `Winston Medical Centre received your appointment request, ${patientName}.`,
        `Service: ${department}`,
        `Preferred date: ${date}`,
        `Preferred time: ${time}`,
        listedFee ? `Listed fee: ${listedFee}` : '',
        `Reference: ${appointment.id.slice(0, 8)}`,
        'Our team will contact you to confirm availability. For help, call 0726 244040 or 0708 130100.',
      ].filter(Boolean).join('\n');

      await sendWhatsAppMessage({
        recipientPhone: patient.phoneNumber,
        messageText: confirmationText,
      });

      await prisma.messageLog.create({
        data: {
          patientId: patient.id,
          sender: 'BOT',
          body: confirmationText,
          timestamp: new Date(),
        },
      });

      console.info('[WhatsApp Booking Saved]', {
        patientId: patient.id,
        appointmentId: appointment.id,
        date,
        time,
        department,
      });

      return;
    } catch (error) {
      console.error('[WhatsApp Booking Save Failed]', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : error,
      });
      return;
    }
  }

  const lastInteractionHours = await getLastInteractionHours(patient.id);
  const replyText = generateBotReply({
    patientName: patientName || null,
    message: effectiveMessage,
    isReturning: isConversationStale(lastInteractionHours),
    lastInteractionHours,
  });

  if (!replyText.trim()) {
    return;
  }

  try {
    const whatsappResult = await sendWhatsAppMessage({
      recipientPhone: patient.phoneNumber,
      messageText: replyText,
    });

    await prisma.messageLog.create({
      data: {
        patientId: patient.id,
        sender: 'BOT',
        body: replyText,
        timestamp: new Date(),
      },
    });

    console.info('[WhatsApp Auto Reply Sent]', {
      patientId: patient.id,
      recipientPhone: patient.phoneNumber,
      messageId: whatsappResult.messageId,
      simulated: whatsappResult.simulated,
      patientName: patientName || null,
    });
  } catch (error) {
    if (error instanceof WhatsAppApiError) {
      console.error('[WhatsApp Auto Reply API Error]', {
        patientId: patient.id,
        recipientPhone: patient.phoneNumber,
        status: error.status,
        metaCode: error.metaCode,
        metaType: error.metaType,
        metaDetails: error.metaDetails,
        fbTraceId: error.fbTraceId,
      });
      return;
    }

    console.error('[WhatsApp Auto Reply Send Failed]', {
      patientId: patient.id,
      recipientPhone: patient.phoneNumber,
      error: error instanceof Error ? error.message : error,
    });
  }
}

/**
 * Converts the incoming Meta timestamp, which is in Unix seconds,
 * into a JavaScript Date object.
 */
function getWebhookMessageDate(timestamp?: string): Date {
  if (!timestamp) {
    return new Date();
  }

  const timestampSeconds = Number(timestamp);

  if (!Number.isFinite(timestampSeconds)) {
    return new Date();
  }

  return new Date(timestampSeconds * 1000);
}

/**
 * Gets a displayable body for text, buttons, interactive messages,
 * media, voice notes, documents, and location messages.
 */
function getMessageBody(message: WhatsAppIncomingMessage): string {
  if (message.type === 'text') {
    return message.text?.body?.trim() || '';
  }

  if (message.type === 'button') {
    return (
      message.button?.text?.trim() ||
      message.button?.payload?.trim() ||
      '[Button response]'
    );
  }

  if (message.type === 'interactive') {
    if (message.interactive?.type === 'button_reply') {
      return (
        message.interactive.button_reply?.id?.trim() ||
        message.interactive.button_reply?.title?.trim() ||
        '[Interactive button response]'
      );
    }

    if (message.interactive?.type === 'list_reply') {
      return (
        message.interactive.list_reply?.id?.trim() ||
        message.interactive.list_reply?.title?.trim() ||
        message.interactive.list_reply?.description?.trim() ||
        '[Interactive list response]'
      );
    }

    return '[Interactive WhatsApp response]';
  }

  if (message.type === 'image') {
    const caption = message.image?.caption?.trim();

    return caption
      ? `[Image] ${caption}`
      : '[Image received]';
  }

  if (message.type === 'document') {
    const filename = message.document?.filename?.trim();
    const caption = message.document?.caption?.trim();

    if (filename && caption) {
      return `[Document: ${filename}] ${caption}`;
    }

    if (filename) {
      return `[Document received: ${filename}]`;
    }

    if (caption) {
      return `[Document] ${caption}`;
    }

    return '[Document received]';
  }

  if (message.type === 'audio') {
    return '[Voice note received]';
  }

  if (message.type === 'video') {
    const caption = message.video?.caption?.trim();

    return caption
      ? `[Video] ${caption}`
      : '[Video received]';
  }

  if (message.type === 'location') {
    const name = message.location?.name?.trim();
    const address = message.location?.address?.trim();

    if (name && address) {
      return `[Location] ${name} — ${address}`;
    }

    if (name) {
      return `[Location] ${name}`;
    }

    if (address) {
      return `[Location] ${address}`;
    }

    return '[Location received]';
  }

  return `[Unsupported WhatsApp message type: ${message.type || 'unknown'}]`;
}

/**
 * Finds a profile name from the Meta contacts array.
 */
function getContactProfileName(
  contacts: WhatsAppContact[],
  phoneNumber: string,
): string | null {
  const contact = contacts.find((item) => {
    const contactNumber = normalizePhoneNumber(item.wa_id || '');

    return contactNumber === phoneNumber;
  });

  return contact?.profile?.name?.trim() || null;
}

/* ==========================================================================
   WEBHOOK CONTROLLER
   ========================================================================== */

/**
 * POST /api/whatsapp/webhook
 *
 * Receives WhatsApp events sent by Meta.
 *
 * Main responsibilities:
 * 1. Read incoming patient WhatsApp messages.
 * 2. Find or create a Patient using the WhatsApp phone number.
 * 3. Save incoming message into MessageLog.
 * 4. Set chatStatus to PENDING_AGENT.
 * 5. Return HTTP 200 so Meta knows the webhook was accepted.
 */
export async function handleWhatsAppWebhook(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const payload = req.body as WhatsAppWebhookPayload;

    console.info('[WhatsApp Webhook Received]', {
      object: payload?.object,
      entryCount: Array.isArray(payload?.entry)
        ? payload.entry.length
        : 0,
    });

    /*
     * Ignore any event that is not a WhatsApp Business Account webhook.
     */
    if (payload?.object !== 'whatsapp_business_account') {
      console.warn(
        '[WhatsApp Webhook Ignored] Unexpected webhook object.',
        {
          object: payload?.object,
        },
      );

      res.sendStatus(200);
      return;
    }

    const entries = Array.isArray(payload.entry)
      ? payload.entry
      : [];

    for (const entry of entries) {
      const changes = Array.isArray(entry.changes)
        ? entry.changes
        : [];

      for (const change of changes) {
        /*
         * WhatsApp incoming messages and delivery/read statuses
         * normally arrive under field: "messages".
         */
        if (change.field !== 'messages') {
          console.info('[WhatsApp Webhook Ignored] Unsupported event field.', {
            field: change.field,
          });

          continue;
        }

        const value = change.value;

        if (!value) {
          continue;
        }

        const contacts = Array.isArray(value.contacts)
          ? value.contacts
          : [];

        const incomingMessages = Array.isArray(value.messages)
          ? value.messages
          : [];

        const statuses = Array.isArray(value.statuses)
          ? value.statuses
          : [];

        /*
         * These status events are generated for messages sent from
         * your system to a patient.
         *
         * They are not patient messages, so they are logged only.
         */
        for (const status of statuses) {
          console.info('[WhatsApp Message Status Update]', {
            whatsappMessageId: status.id,
            status: status.status,
            recipientPhone: status.recipient_id,
            error: status.errors?.[0]?.error_data?.details ||
              status.errors?.[0]?.message ||
              null,
          });
        }

        /*
         * These are messages sent from the patient's WhatsApp number
         * to your connected WhatsApp Business number.
         */
        for (const incomingMessage of incomingMessages) {
          const senderPhoneRaw = incomingMessage.from?.trim();
          const whatsappMessageId = incomingMessage.id?.trim();
          const messageType = incomingMessage.type || 'unknown';

          if (!senderPhoneRaw) {
            console.warn(
              '[WhatsApp Incoming Message Ignored] Missing sender phone number.',
              {
                whatsappMessageId,
                messageType,
              },
            );

            continue;
          }

          const senderPhone = normalizePhoneNumber(senderPhoneRaw);

          if (!senderPhone) {
            console.warn(
              '[WhatsApp Incoming Message Ignored] Invalid sender phone number.',
              {
                senderPhoneRaw,
                whatsappMessageId,
              },
            );

            continue;
          }

          const messageBody = getMessageBody(incomingMessage);

          if (!messageBody) {
            console.warn(
              '[WhatsApp Incoming Message Ignored] Empty message body.',
              {
                senderPhoneLast4: senderPhone.slice(-4),
                whatsappMessageId,
                messageType,
              },
            );

            continue;
          }

          const sentAt = getWebhookMessageDate(
            incomingMessage.timestamp,
          );

          if (whatsappMessageId) {
            const alreadyProcessed = await prisma.messageLog.findUnique({
              where: { whatsappMessageId },
              select: { id: true },
            });

            if (alreadyProcessed) {
              console.info('[WhatsApp Duplicate Event Ignored]', {
                whatsappMessageId,
              });
              continue;
            }
          }

          const profileName = getContactProfileName(
            contacts,
            senderPhone,
          );

          console.info('[WhatsApp Incoming Message]', {
            senderPhoneLast4: senderPhone.slice(-4),
            whatsappMessageId,
            messageType,
            profileName,
          });

          /*
           * Find the existing patient/chat by WhatsApp number.
           *
           * Patient.phoneNumber should be stored consistently in
           * international digits-only format, for example:
           *
           * 254712345678
           */
          let patient = await prisma.patient.findFirst({
            where: {
              phoneNumber: senderPhone,
            },
            select: {
              id: true,
              phoneNumber: true,
              chatStatus: true,
              assignedTo: true,
              agentLastActiveAt: true,
              fullName: true,
            },
          });

          /*
           * A first-time WhatsApp sender gets a new patient/chat record.
           *
           * If your Patient Prisma model has other required fields,
           * add them in this `data` object.
           */
          if (!patient) {
            patient = await prisma.patient.create({
              data: {
                phoneNumber: senderPhone,
                chatStatus: 'BOT',
              },
              select: {
                id: true,
                phoneNumber: true,
                chatStatus: true,
                assignedTo: true,
                agentLastActiveAt: true,
                fullName: true,
              },
            });

            console.info('[WhatsApp New Patient Created]', {
              patientId: patient.id,
              phoneLast4: senderPhone.slice(-4),
              profileName,
            });
          }

          const storedName = isUsablePatientName(patient.fullName)
            ? patient.fullName
            : null;
          const profileNameCandidate = isUsablePatientName(profileName)
            ? profileName
            : null;
          const detectedName = storedName ||
            extractPatientName(messageBody) ||
            profileNameCandidate;

          if (detectedName !== patient.fullName) {
            patient = await prisma.patient.update({
              where: {
                id: patient.id,
              },
              data: {
                fullName: detectedName,
              },
              select: {
                id: true,
                phoneNumber: true,
                chatStatus: true,
                assignedTo: true,
                agentLastActiveAt: true,
                fullName: true,
              },
            });
          }

          const duplicateWindowEnd = new Date(
            sentAt.getTime() + 60_000,
          );
          const duplicateWindowStart = new Date(
            sentAt.getTime() - 60_000,
          );

          const duplicateMessage = await prisma.messageLog.findFirst({
            where: {
              patientId: patient.id,
              sender: 'PATIENT',
              body: messageBody,
              timestamp: {
                gte: duplicateWindowStart,
                lte: duplicateWindowEnd,
              },
            },
            select: {
              id: true,
            },
          });

          if (duplicateMessage) {
            console.info(
              '[WhatsApp Incoming Message Duplicate Ignored]',
              {
                patientId: patient.id,
                duplicateMessageLogId: duplicateMessage.id,
                whatsappMessageId,
              },
            );

            continue;
          }

          /*
           * Save incoming WhatsApp message to your MessageLog table.
           *
           * This is what makes the text available in:
           *
           * GET /api/agent/chats
           */
          const [savedMessage, updatedPatient] =
            await prisma.$transaction([
              prisma.messageLog.create({
                data: {
                  patientId: patient.id,
                  sender: 'PATIENT',
                  body: messageBody,
                  whatsappMessageId: whatsappMessageId || undefined,
                  timestamp: sentAt,
                },
              }),

              prisma.patient.update({
                where: {
                  id: patient.id,
                },
                data: {
                  /*
                   * Keep an active agent assignment if a staff member
                   * already owns the conversation.
                   */
                  chatStatus: patient.chatStatus === 'AGENT_ACTIVE'
                    ? 'AGENT_ACTIVE'
                    : isHumanSupportRequest(messageBody) && !isNewBookingRequest(messageBody)
                      ? 'PENDING_AGENT'
                      : 'BOT',
                },
                select: {
                  id: true,
                  phoneNumber: true,
                  chatStatus: true,
                  assignedTo: true,
                  agentLastActiveAt: true,
                },
              }),
            ]);

          console.info('[WhatsApp Incoming Message Saved]', {
            patientId: updatedPatient.id,
            messageLogId: savedMessage.id,
            senderPhoneLast4: senderPhone.slice(-4),
            whatsappMessageId,
            messageType,
            chatStatus: updatedPatient.chatStatus,
            assignedTo: updatedPatient.assignedTo,
          });

          await sendBotReply(
            {
              id: patient.id,
              phoneNumber: patient.phoneNumber,
              fullName: patient.fullName || detectedName || null,
              chatStatus: patient.chatStatus,
            },
            messageBody,
          );
        }
      }
    }

    /*
     * Meta needs a successful response.
     * A non-2xx status can cause Meta to retry the same event.
     */
    res.sendStatus(200);
  } catch (error) {
    console.error(
      '[WhatsApp Webhook Controller Error]',
      error instanceof Error ? error.stack || error.message : error,
    );

    /*
     * Returning 500 tells Meta delivery failed.
     * Meta may retry the event later.
     */
    res.status(500).json({
      success: false,
      error: 'Unable to process incoming WhatsApp webhook event.',
    });
  }
}

/* ==========================================================================
   INFOBIP WEBHOOK ADAPTER
   ========================================================================== */

type InfobipInboundResult = {
  from?: string;
  integrationType?: string;
  receivedAt?: string;
  messageId?: string;
  message?: {
    type?: string;
    text?: string;
    id?: string;
    title?: string;
    description?: string;
    caption?: string;
    filename?: string;
    latitude?: number;
    longitude?: number;
    name?: string;
    address?: string;
  };
  contact?: {
    name?: string;
  };
};

type InfobipWebhookPayload = {
  results?: InfobipInboundResult[];
};

function mapInfobipMessage(
  result: InfobipInboundResult,
): WhatsAppIncomingMessage | null {
  const from = result.from?.trim();
  const message = result.message;

  // This existing patient workflow requires a real phone number.
  // Do not mistake a WhatsApp business-scoped user ID for a phone number.
  if (!from || !/^\+?\d{7,15}$/.test(from) || !message) {
    return null;
  }

  const rawType = (message.type || 'UNKNOWN').toUpperCase();
  const timestamp = result.receivedAt
    ? String(Math.floor(new Date(result.receivedAt).getTime() / 1000))
    : String(Math.floor(Date.now() / 1000));

  if (rawType === 'TEXT') {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'text',
      text: { body: message.text || '' },
    };
  }

  if (
    rawType === 'INTERACTIVE_BUTTON_REPLY' ||
    rawType === 'BUTTON_REPLY'
  ) {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: {
          id: message.id,
          title: message.title,
        },
      },
    };
  }

  if (
    rawType === 'INTERACTIVE_LIST_REPLY' ||
    rawType === 'LIST_REPLY'
  ) {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'interactive',
      interactive: {
        type: 'list_reply',
        list_reply: {
          id: message.id,
          title: message.title,
          description: message.description,
        },
      },
    };
  }

  if (rawType === 'IMAGE') {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'image',
      image: { caption: message.caption },
    };
  }

  if (rawType === 'DOCUMENT') {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'document',
      document: {
        filename: message.filename,
        caption: message.caption,
      },
    };
  }

  if (rawType === 'AUDIO' || rawType === 'VOICE') {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'audio',
      audio: {},
    };
  }

  if (rawType === 'VIDEO') {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'video',
      video: { caption: message.caption },
    };
  }

  if (rawType === 'LOCATION') {
    return {
      from,
      id: result.messageId,
      timestamp,
      type: 'location',
      location: {
        latitude: message.latitude,
        longitude: message.longitude,
        name: message.name,
        address: message.address,
      },
    };
  }

  return {
    from,
    id: result.messageId,
    timestamp,
    type: rawType.toLowerCase(),
  };
}

/**
 * POST /webhook/infobip
 *
 * Verifies Infobip's HMAC-SHA-256 signature, adapts inbound events
 * to the existing WhatsApp webhook format, and reuses the existing
 * patient, message storage, deduplication, and bot reply workflow.
 */
export async function handleInfobipWhatsAppWebhook(
  req: Request,
  res: Response,
): Promise<void> {
  const secret = process.env.INFOBIP_WEBHOOK_SECRET?.trim();
  const algorithm = process.env.INFOBIP_WEBHOOK_HMAC_ALGORITHM
    ?.trim()
    .toUpperCase();

  if (!secret || algorithm !== 'HMAC_SHA_256') {
    console.error('[Infobip Webhook Configuration Error]', {
      hasSecret: Boolean(secret),
      algorithmConfigured: Boolean(algorithm),
    });

    res.status(500).json({
      success: false,
      error: 'Infobip webhook authentication is not configured.',
    });
    return;
  }

  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  const signature = req.get('X-Hub-Signature')?.trim();

  if (!rawBody || !signature || !/^[a-f0-9]{64}$/i.test(signature)) {
    res.status(401).json({
      success: false,
      error: 'Invalid webhook signature.',
    });
    return;
  }

  const expectedSignature = createHmac('sha256', secret)
    .update(rawBody)
    .digest();

  const receivedSignature = Buffer.from(signature, 'hex');

  if (
    receivedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(receivedSignature, expectedSignature)
  ) {
    console.warn('[Infobip Webhook Rejected] Signature verification failed.');

    res.status(401).json({
      success: false,
      error: 'Webhook authentication failed.',
    });
    return;
  }

  try {
    const payload = req.body as InfobipWebhookPayload;
    const results = Array.isArray(payload?.results) ? payload.results : [];

    const messages = results
      .filter((result) =>
        !result.integrationType ||
        result.integrationType.toUpperCase() === 'WHATSAPP'
      )
      .map(mapInfobipMessage)
      .filter(
        (message): message is WhatsAppIncomingMessage => message !== null,
      );

    if (!messages.length) {
      console.info('[Infobip Webhook] No supported phone-based inbound messages.');
      res.sendStatus(200);
      return;
    }

    const contacts: WhatsAppContact[] = results
      .filter((result) => result.contact?.name && result.from)
      .map((result) => ({
        wa_id: result.from,
        profile: { name: result.contact?.name },
      }));

    const originalBody = req.body;

    req.body = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            contacts,
            messages,
          },
        }],
      }],
    };

    try {
      await handleWhatsAppWebhook(req, res);
    } finally {
      req.body = originalBody;
    }
  } catch (error) {
    console.error(
      '[Infobip Webhook Controller Error]',
      error instanceof Error ? error.stack || error.message : error,
    );

    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: 'Unable to process incoming Infobip WhatsApp event.',
      });
    }
  }
}
