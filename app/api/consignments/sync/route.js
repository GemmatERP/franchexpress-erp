import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
import { adminDb, adminAuth, admin } from '../../../../lib/firebase-admin';
import { fetchLiveStatus, isIndiaPost, mapTrackingStatusToDeliveryStatus, parseDeliveryDate } from '../../../../lib/tracking';
import { invalidateStatsCache, getCachedRole, setCachedRole } from '../../../../lib/stats-cache';
import { sendShipmentNotification } from '../../../../lib/notifications';

// Helper to delay execution (prevent rate limiting issues on FranchExpress server)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function GET(req) {
  try {
    const { searchParams } = new URL(req.url);
    const secretParam = searchParams.get('secret');
    const authHeader = req.headers.get('authorization');
    
    let headerSecret = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      headerSecret = authHeader.split('Bearer ')[1];
    }
    const xSyncSecret = req.headers.get('x-sync-secret');

    // Verify sync secret (cron scheduler auth)
    const isSecretValid = (
      (process.env.SYNC_SECRET && secretParam === process.env.SYNC_SECRET) ||
      (process.env.SYNC_SECRET && headerSecret === process.env.SYNC_SECRET) ||
      (process.env.SYNC_SECRET && xSyncSecret === process.env.SYNC_SECRET)
    );

    let isAuthorizedUser = false;
    let trigger = 'scheduler';
    let triggeredByUid = 'system';
    let triggeredByName = 'Scheduler (cron-job.org)';

    if (!isSecretValid) {
      // Try standard Firebase user token authentication (for admin override manual sync)
      if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
          const token = authHeader.split('Bearer ')[1];
          const decodedToken = await adminAuth.verifyIdToken(token);
          // Check role cache first, then Firestore
          let role = getCachedRole(decodedToken.uid);
          if (!role) {
            const userDoc = await adminDb.collection('users').doc(decodedToken.uid).get();
            role = userDoc.exists ? (userDoc.data().role || 'employee') : 'employee';
            setCachedRole(decodedToken.uid, role);
          }
          if (role === 'admin') {
            isAuthorizedUser = true;
            trigger = 'admin_manual';
            triggeredByUid = decodedToken.uid;
            triggeredByName = decodedToken.name || 'Admin';
          }
        } catch (authErr) {
          console.warn('Firebase token auth failed in sync route:', authErr.message);
        }
      }
    }

    if (!isSecretValid && !isAuthorizedUser) {
      return NextResponse.json(
        { error: 'Unauthorized: Invalid secret key or insufficient permissions' },
        { status: 401 }
      );
    }

    const startTime = Date.now();

    // Compute 60-day cutoff date for Firestore query
    const sixtyDaysAgo = new Date();
    sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);
    sixtyDaysAgo.setHours(0, 0, 0, 0);
    const ts60 = admin.firestore.Timestamp.fromDate(sixtyDaysAgo);

    // ── Optimized: date filter pushed into Firestore, not in-memory ──────────
    // Composite index required: (deliveryStatus ASC, date ASC)
    // This avoids fetching all pending docs across all time then discarding old ones.
    let filteredDocs;
    try {
      const consignmentsSnap = await adminDb.collection('consignments')
        .where('deliveryStatus', 'in', ['Booked', 'Processing', 'Processed', 'Pending', 'Transit', 'Reached Destination', 'Out of Delivery', 'Holding at HUB'])
        .where('date', '>=', ts60)
        .orderBy('date', 'desc')
        .get();
      filteredDocs = consignmentsSnap.docs;
    } catch (err) {
      if (err.message.includes('index') || err.message.includes('FAILED_PRECONDITION')) {
        console.warn('Sync composite index not ready. Querying pending docs and filtering in-memory.');
        // Fallback: Query all pending status codes (standard single-field index)
        const allPending = await adminDb.collection('consignments')
          .where('deliveryStatus', 'in', ['Booked', 'Processing', 'Processed', 'Pending', 'Transit', 'Reached Destination', 'Out of Delivery', 'Holding at HUB'])
          .get();
        // Filter and sort in-memory
        const threshold = sixtyDaysAgo.getTime();
        filteredDocs = allPending.docs.filter((doc) => {
          const d = doc.data();
          const t = d.date?.toDate?.()?.getTime() ?? new Date(d.date).getTime();
          return t >= threshold;
        });
        filteredDocs.sort((a, b) => {
          const at = a.data().date?.toDate?.()?.getTime() ?? new Date(a.data().date).getTime();
          const bt = b.data().date?.toDate?.()?.getTime() ?? new Date(b.data().date).getTime();
          return bt - at;
        });
      } else {
        throw err;
      }
    }
    // Prioritize by lastSyncedAt (ascending) to cycle through all pending items, and limit to 15 to avoid timeout
    filteredDocs.sort((a, b) => {
      const ad = a.data();
      const bd = b.data();
      const at = ad.lastSyncedAt?.toDate ? ad.lastSyncedAt.toDate().getTime() : 0;
      const bt = bd.lastSyncedAt?.toDate ? bd.lastSyncedAt.toDate().getTime() : 0;
      if (at === bt) {
        const adt = ad.date?.toDate ? ad.date.toDate().getTime() : new Date(ad.date || 0).getTime();
        const bdt = bd.date?.toDate ? bd.date.toDate().getTime() : new Date(bd.date || 0).getTime();
        return bdt - adt;
      }
      return at - bt;
    });

    const docsToProcess = filteredDocs.slice(0, 15);
    const pendingCount = docsToProcess.length;
    
    if (pendingCount === 0) {
      const durationMs = Date.now() - startTime;
      const logDoc = {
        timestamp: admin.firestore.Timestamp.now(),
        trigger,
        triggeredByUid,
        triggeredByName,
        totalProcessed: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        durationMs,
        details: []
      };
      await adminDb.collection('sync_logs').add(logDoc);

      return NextResponse.json({
        message: 'No pending shipments to sync',
        processed: 0,
        updated: 0,
        skipped: 0,
        failed: 0
      });
    }

    // Process consignments
    let updatedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const details = [];
    const batch = adminDb.batch();
    let batchHasWrites = false;

    // Use sequential queries with a small delay to avoid overwhelming the proxy
    for (const doc of docsToProcess) {
      const data = doc.data();
      const awb = data.awbNumber;
      const oldStatus = data.deliveryStatus;

      if (!awb) {
        skippedCount++;
        continue;
      }

      // Skip India Post consignments (no tracking or WhatsApp notifications)
      if (isIndiaPost(data.courierPartner)) {
        batch.update(doc.ref, { lastSyncedAt: admin.firestore.Timestamp.now() });
        batchHasWrites = true;
        skippedCount++;
        details.push({
          awb,
          sno: data.sno,
          result: 'skipped',
          reason: 'India Post tracking & notifications disabled',
        });
        continue;
      }

      // Small delay of 250ms between requests
      await delay(250);

      try {
        const live = await fetchLiveStatus(awb, data.courierPartner || 'Franch Express');
        if (live) {
          const mappedStatus = mapTrackingStatusToDeliveryStatus(
            live.statusTxt,
            live.statusType || '',
            oldStatus
          );

          if (mappedStatus !== oldStatus) {
            const updatePayload = {
              deliveryStatus: mappedStatus,
              lastSyncedAt: admin.firestore.Timestamp.now()
            };

            // If status is Delivered, set deliveredDate from live delv_dtm if possible
            if (mappedStatus === 'Delivered') {
              const delvDate = parseDeliveryDate(live.rawDelvDtm || live.delv_dtm);
              updatePayload.deliveredDate = admin.firestore.Timestamp.fromDate(delvDate);
            }

            batch.update(doc.ref, updatePayload);
            batchHasWrites = true;
            updatedCount++;

            // Trigger WhatsApp notifications on status change
            try {
              await sendShipmentNotification({
                consigneePhone: data.consigneePhone,
                consigneeName: data.consigneeName,
                consignorPhone: data.consignorPhone,
                consignorName: data.consignorName,
                awb: awb,
                status: mappedStatus,
                courierPartner: data.courierPartner,
              });
            } catch (notifyErr) {
              console.error(`[Sync Notification Error] AWB ${awb}: ${notifyErr.message}`);
            }

            details.push({
              awb,
              sno: data.sno,
              oldStatus,
              newStatus: mappedStatus,
              result: 'updated'
            });
          } else {
            batch.update(doc.ref, { lastSyncedAt: admin.firestore.Timestamp.now() });
            batchHasWrites = true;
            skippedCount++;
            details.push({
              awb,
              sno: data.sno,
              result: 'skipped',
              reason: 'Status unchanged'
            });
          }
        } else {
          batch.update(doc.ref, { lastSyncedAt: admin.firestore.Timestamp.now() });
          batchHasWrites = true;
          failedCount++;
          details.push({
            awb,
            sno: data.sno,
            result: 'failed',
            reason: 'Proxy API returned empty or invalid status'
          });
        }
      } catch (err) {
        batch.update(doc.ref, { lastSyncedAt: admin.firestore.Timestamp.now() });
        batchHasWrites = true;
        failedCount++;
        details.push({
          awb,
          sno: data.sno,
          result: 'failed',
          reason: err.message
        });
      }
    }

    // Commit batch update if there are edits
    if (batchHasWrites) {
      await batch.commit();
      invalidateStatsCache(); // Invalidate dashboard statistics cache
    }

    const durationMs = Date.now() - startTime;

    // Record execution logs in sync_logs collection
    const logDoc = {
      timestamp: admin.firestore.Timestamp.now(),
      trigger,
      triggeredByUid,
      triggeredByName,
      totalProcessed: pendingCount,
      updatedCount,
      skippedCount,
      failedCount,
      durationMs,
      details: details.slice(0, 100) // Keep the log size bounded in Firestore
    };

    await adminDb.collection('sync_logs').add(logDoc);

    // Auto-cleanup: delete records older than 30 days to optimize Firestore size
    try {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      
      const cutoffTimestamp = admin.firestore.Timestamp.fromDate(thirtyDaysAgo);
      const cutoffIsoString = thirtyDaysAgo.toISOString();

      // 1. Clean old sync_logs
      const oldSyncLogsSnap = await adminDb.collection('sync_logs')
        .where('timestamp', '<', cutoffTimestamp)
        .get();

      if (!oldSyncLogsSnap.empty) {
        const syncBatch = adminDb.batch();
        oldSyncLogsSnap.docs.forEach(doc => syncBatch.delete(doc.ref));
        await syncBatch.commit();
        console.log(`[Cleanup] Deleted ${oldSyncLogsSnap.size} old sync logs.`);
      }

      // 2. Clean old whatsapp_messages
      const oldMessagesSnap = await adminDb.collection('whatsapp_messages')
        .where('timestamp', '<', cutoffIsoString)
        .get();

      if (!oldMessagesSnap.empty) {
        const msgBatch = adminDb.batch();
        oldMessagesSnap.docs.slice(0, 500).forEach(doc => msgBatch.delete(doc.ref));
        await msgBatch.commit();
        console.log(`[Cleanup] Deleted ${Math.min(oldMessagesSnap.size, 500)} old WhatsApp messages.`);
      }

      // 3. Clean old legacy whatsapp_logs
      const oldLegacyLogsSnap = await adminDb.collection('whatsapp_logs')
        .where('timestamp', '<', cutoffIsoString)
        .get();

      if (!oldLegacyLogsSnap.empty) {
        const legacyBatch = adminDb.batch();
        oldLegacyLogsSnap.docs.slice(0, 500).forEach(doc => legacyBatch.delete(doc.ref));
        await legacyBatch.commit();
        console.log(`[Cleanup] Deleted ${Math.min(oldLegacyLogsSnap.size, 500)} old legacy WhatsApp logs.`);
      }
    } catch (cleanupErr) {
      console.error('[Auto-Cleanup Error]:', cleanupErr.message);
    }

    return NextResponse.json({
      message: 'Automatic sync execution complete',
      processed: pendingCount,
      updated: updatedCount,
      skipped: skippedCount,
      failed: failedCount,
      durationMs
    });

  } catch (error) {
    console.error('API Sync Route Error:', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
