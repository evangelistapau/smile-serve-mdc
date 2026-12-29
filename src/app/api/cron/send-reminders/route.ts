import { timingSafeEqual } from 'crypto'
import { NextRequest } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/adminClient'
import {
    formatDbTimeToDisplay,
    formatIsoDateToReadable,
    renderSmsTemplate,
    sendHttpSms,
} from '@/lib/sms/httpSms'

export const dynamic = 'force-dynamic'

const PH_OFFSET_MS = 8 * 60 * 60 * 1000
const REMINDER_LEAD_MS = 2 * 60 * 60 * 1000 // 2 hours before appointment

const DEFAULT_REMINDER_TEMPLATE =
    'Hi {patient_name}, reminder: your appointment at {appointment_time} today is in 2 hours. See you soon!'

function toPhDateISO(epochMs: number): string {
    const ph = new Date(epochMs + PH_OFFSET_MS)
    const y = ph.getUTCFullYear()
    const m = String(ph.getUTCMonth() + 1).padStart(2, '0')
    const d = String(ph.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
}

function isAuthorized(req: NextRequest): { ok: boolean; misconfigured?: boolean } {
    const secret = process.env.CRON_SECRET
    if (!secret) {
        return { ok: false, misconfigured: true }
    }

    const authHeader = req.headers.get('authorization') ?? ''
    const expected = `Bearer ${secret}`
    const a = Buffer.from(authHeader)
    const b = Buffer.from(expected)

    if (a.length !== b.length) return { ok: false }
    return { ok: timingSafeEqual(a, b) }
}

async function handleSendReminders(req: NextRequest) {
    const auth = isAuthorized(req)
    if (auth.misconfigured) {
        console.error('CRON_SECRET is not configured')
        return Response.json({ error: 'Server misconfigured' }, { status: 500 })
    }
    if (!auth.ok) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // 1. Read SMS settings once for this batch
    const { data: settings, error: settingsError } = await supabaseAdmin
        .from('sms_settings')
        .select('sender_number, reminder_message')
        .eq('id', 1)
        .single()

    if (settingsError || !settings) {
        console.error('Failed to read SMS settings:', settingsError?.message)
        return Response.json({ error: 'SMS settings not configured' }, { status: 500 })
    }

    if (!settings.sender_number) {
        return Response.json({ error: 'Sender number not configured' }, { status: 400 })
    }

    const reminderTemplate = settings.reminder_message || DEFAULT_REMINDER_TEMPLATE

    // 2. Fetch unsent appointments up through the end of the 2-hour lookahead window (PH time)
    const nowMs = Date.now()
    const windowEndMs = nowMs + REMINDER_LEAD_MS
    const endDatePh = toPhDateISO(windowEndMs)

    const { data: candidates, error: queryError } = await supabaseAdmin
        .from('appointment')
        .select('appointment_id, patient_name, phone_number, appointment_date, appointment_time')
        .eq('reminder_sent', false)
        .lte('appointment_date', endDatePh)

    if (queryError) {
        console.error('Failed to query pending reminder appointments:', queryError.message)
        return Response.json({ error: 'Failed to query appointments' }, { status: 500 })
    }

    let sent = 0
    let skipped = 0
    let failed = 0
    const expiredIds: string[] = []

    for (const appt of candidates ?? []) {
        const apptMs = new Date(`${appt.appointment_date}T${appt.appointment_time}+08:00`).getTime()
        if (Number.isNaN(apptMs)) {
            skipped++
            continue
        }

        // Appointment already started/passed — mark as handled so it is not re-scanned
        if (apptMs <= nowMs) {
            expiredIds.push(appt.appointment_id)
            continue
        }

        // Still more than 2 hours away
        if (apptMs > windowEndMs) {
            continue
        }

        // Missing phone number — mark as handled and skip
        if (!appt.phone_number?.trim()) {
            expiredIds.push(appt.appointment_id)
            skipped++
            continue
        }

        // 3. Atomically claim this appointment before calling httpSMS.
        //    - Prevents duplicate sends if two cron runs overlap.
        //    - If the appointment was deleted right before this runs, 0 rows match -> no SMS sent.
        const { data: claimed, error: claimError } = await supabaseAdmin
            .from('appointment')
            .update({ reminder_sent: true })
            .eq('appointment_id', appt.appointment_id)
            .eq('reminder_sent', false)
            .select('appointment_id')

        if (claimError || !claimed || claimed.length === 0) {
            skipped++
            continue
        }

        const displayTime = formatDbTimeToDisplay(appt.appointment_time)
        const readableDate = formatIsoDateToReadable(appt.appointment_date)
        const message = renderSmsTemplate(reminderTemplate, {
            patientName: appt.patient_name || 'Patient',
            appointmentDate: readableDate,
            appointmentTime: displayTime,
        })

        try {
            const result = await sendHttpSms({
                phone: appt.phone_number,
                message,
                from: settings.sender_number,
                logMeta: {
                    patientName: appt.patient_name || undefined,
                    messageType: 'reminder',
                },
            })

            if (result.ok) {
                sent++
            } else {
                console.error('httpSMS reminder send failed:', result.status, result.data)
                // Revert so the next cron tick can retry while the appointment is still upcoming
                await supabaseAdmin
                    .from('appointment')
                    .update({ reminder_sent: false })
                    .eq('appointment_id', appt.appointment_id)
                failed++
            }
        } catch (err) {
            console.error('Error sending reminder SMS:', err)
            await supabaseAdmin
                .from('appointment')
                .update({ reminder_sent: false })
                .eq('appointment_id', appt.appointment_id)
            failed++
        }
    }

    // Batch-close expired/invalid rows so the partial index stays small
    if (expiredIds.length > 0) {
        const { error: expireError } = await supabaseAdmin
            .from('appointment')
            .update({ reminder_sent: true })
            .in('appointment_id', expiredIds)

        if (expireError) {
            console.error('Failed to mark expired appointments:', expireError.message)
        }
    }

    return Response.json({
        ok: true,
        checked: candidates?.length ?? 0,
        sent,
        skipped,
        expired: expiredIds.length,
        failed,
    })
}

export async function GET(req: NextRequest) {
    return handleSendReminders(req)
}

export async function POST(req: NextRequest) {
    return handleSendReminders(req)
}
