import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
import { adminDb, admin } from '../../../lib/firebase-admin';
import { invalidateStatsCache } from '../../../lib/stats-cache';
import {
  trackAWB,
  mapTrackingStatusToDeliveryStatus,
  parseDeliveryDate,
} from '../../../lib/tracking';

export async function POST(req) {
  try {
    const { awb, courierPartner, consignmentId } = await req.json();

    if (!awb) {
      return NextResponse.json({ error: 'AWB number is required' }, { status: 400 });
    }

    let resolvedPartner = courierPartner || '';
    let consignmentRef = null;
    let consignmentData = null;

    // Look up consignment in Firestore so we know the courierPartner and can sync status updates
    if (adminDb) {
      try {
        if (consignmentId) {
          const snap = await adminDb.collection('consignments').doc(consignmentId).get();
          if (snap.exists) {
            consignmentRef = snap.ref;
            consignmentData = snap.data();
          }
        } else {
          const snap = await adminDb
            .collection('consignments')
            .where('awbNumber', '==', String(awb).trim())
            .limit(1)
            .get();
          if (!snap.empty) {
            consignmentRef = snap.docs[0].ref;
            consignmentData = snap.docs[0].data();
          }
        }

        if (!resolvedPartner && consignmentData?.courierPartner) {
          resolvedPartner = consignmentData.courierPartner;
        }
      } catch (lookupErr) {
        console.warn(`Consignment lookup warning for AWB ${awb}: ${lookupErr.message}`);
      }
    }

    const trackingData = await trackAWB(String(awb).trim(), resolvedPartner || 'Franch Express');

    // Reflect live tracking status updates back into Firestore immediately
    let syncedStatus = consignmentData?.deliveryStatus || null;
    let statusUpdated = false;

    if (!trackingData.isSimulated && consignmentRef && consignmentData) {
      const oldStatus = consignmentData.deliveryStatus || '';
      const mappedStatus = mapTrackingStatusToDeliveryStatus(
        trackingData.statusTxt,
        trackingData.statusType || '',
        oldStatus
      );

      if (mappedStatus && mappedStatus !== oldStatus) {
        const updatePayload = {
          deliveryStatus: mappedStatus,
          lastSyncedAt: admin.firestore.Timestamp.now(),
        };

        if (mappedStatus === 'Delivered') {
          const delvDate = parseDeliveryDate(trackingData.rawDelvDtm || trackingData.delv_dtm);
          updatePayload.deliveredDate = admin.firestore.Timestamp.fromDate(delvDate);
        }

        await consignmentRef.update(updatePayload);
        invalidateStatsCache();
        syncedStatus = mappedStatus;
        statusUpdated = true;
      } else {
        await consignmentRef.update({ lastSyncedAt: admin.firestore.Timestamp.now() });
      }
    }

    return NextResponse.json({
      ...trackingData,
      syncedStatus,
      statusUpdated,
    });
  } catch (err) {
    console.error('API Track Proxy Error:', err.message);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
