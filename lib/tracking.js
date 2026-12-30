/**
 * Multi-Courier AWB Tracking helper (FranchExpress & Delhivery)
 */

function formatDelhiveryTimestamp(isoStr) {
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return String(isoStr);
    return d.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return String(isoStr);
  }
}

/**
 * Fetches live tracking details from the Delhivery B2C Order Tracking API.
 * Returns a normalized tracking object, or null if unavailable/invalid.
 */
export async function fetchDelhiveryStatus(awbNumber) {
  if (!awbNumber) {
    throw new Error('AWB number is required');
  }

  const token = process.env.DELHIVERY_API_TOKEN;
  if (!token) {
    console.warn('DELHIVERY_API_TOKEN is not configured; skipping live Delhivery tracking.');
    return null;
  }

  const baseUrl = process.env.DELHIVERY_TRACKING_URL || 'https://track.delhivery.com/api/v1/packages/json/';

  try {
    const url = `${baseUrl}?waybill=${encodeURIComponent(awbNumber)}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Token ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      console.warn(`Delhivery tracking HTTP ${response.status} for AWB ${awbNumber}`);
      return null;
    }

    const result = await response.json();
    const shipment = result?.ShipmentData?.[0]?.Shipment;
    if (!shipment) {
      return null;
    }

    const currentStatusObj = shipment.Status || {};
    const statusType = currentStatusObj.StatusType || '';
    const rawStatus = currentStatusObj.Status || 'In Transit';

    // Delhivery returns Scans oldest-first; reverse so newest is at index 0
    const rawScans = Array.isArray(shipment.Scans) ? [...shipment.Scans].reverse() : [];
    const timeline = rawScans.map((entry) => {
      const sd = entry?.ScanDetail || {};
      const scanText = (sd.Scan || '').toLowerCase();
      const instructions = sd.Instructions || '';
      const scanType = sd.ScanType || '';

      let type = 'info';
      let icon = 'fa-truck';

      if (scanText.includes('delivered') || scanType === 'DL') {
        type = 'success';
        icon = 'fa-check-square-o';
      } else if (scanText.includes('dispatched') || scanText.includes('out for delivery')) {
        type = 'success';
        icon = 'fa-file-text-o';
      } else if (scanText.includes('rto') || scanText.includes('return') || scanText.includes('cancel') || scanType === 'RT' || scanType === 'CN') {
        type = 'danger';
        icon = 'fa-times-circle';
      } else if (scanText.includes('pending') || scanText.includes('hold')) {
        type = 'warning';
        icon = 'fa-home';
      }

      const statusLabel = instructions
        ? `${sd.Scan || 'Update'} — ${instructions}`
        : (sd.Scan || 'Update');

      return {
        date: formatDelhiveryTimestamp(sd.ScanDateTime || sd.StatusDateTime),
        status: statusLabel,
        location: sd.ScannedLocation || '',
        type,
        icon,
      };
    });

    const isDelivered = rawStatus.toLowerCase() === 'delivered' || statusType === 'DL';

    return {
      isSimulated: false,
      courierPartner: 'Delhivery',
      awbNumber: shipment.AWB || awbNumber,
      dl_status: isDelivered ? '1' : '0',
      statusType,
      statusTxt: rawStatus,
      origin: shipment.Origin || '',
      destination: shipment.Destination || '',
      consignment: shipment.ReferenceNo ? `Ref: ${shipment.ReferenceNo} (${shipment.Quantity || 1} Nos)` : `${shipment.Quantity || 1} Nos`,
      bk_dtm: formatDelhiveryTimestamp(shipment.PickUpDate || shipment.PickedupDate),
      delv_dtm: formatDelhiveryTimestamp(shipment.DeliveryDate),
      rawDelvDtm: shipment.DeliveryDate || '',
      expectedDeliveryDate: formatDelhiveryTimestamp(shipment.ExpectedDeliveryDate),
      pod_image: '',
      timeline,
    };
  } catch (error) {
    console.warn(`Delhivery live tracking fetch failed for AWB ${awbNumber}: ${error.message}`);
  }

  return null;
}

/**
 * Returns true if the courier partner is India Post (tracking & WhatsApp disabled).
 */
export function isIndiaPost(courierPartner) {
  return String(courierPartner || '').trim().toLowerCase() === 'india post';
}

/**
 * Fetches live status from the appropriate courier API.
 * - India Post: returns null (tracking disabled)
 * - Delhivery: routes to Delhivery B2C API
 * - All others: defaults to FranchExpress proxy
 */
export async function fetchLiveStatus(awbNumber, courierPartner = 'Franch Express') {
  if (!awbNumber) {
    throw new Error('AWB number is required');
  }

  if (isIndiaPost(courierPartner)) {
    return null;
  }

  if (String(courierPartner || '').trim().toLowerCase() === 'delhivery') {
    return fetchDelhiveryStatus(awbNumber);
  }

  try {
    const response = await fetch('https://franchexpress.com/proxy.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        awb: awbNumber,
        captcha: '',
      }),
      // 8 second timeout to prevent hanging the sync process
      signal: AbortSignal.timeout(8000),
    });

    if (response.ok) {
      const result = await response.json();
      if (result && result.status === 'success' && result.data) {
        const d = result.data;
        
        // Map raw tracking timeline to clean structure
        const timeline = (d.tracking || []).map(t => {
          let type = 'info';
          if (t.awb_colors === 'success') type = 'success';
          else if (t.awb_colors === 'warning') type = 'warning';
          else if (t.awb_colors === 'danger') type = 'danger';

          // Combine from and to for a clean location representation
          let location = t.from || '';
          if (t.to) {
            location += ` → ${t.to}`;
          }

          return {
            date: t.trans_dtm || '',
            status: t.trans_for || '',
            location,
            type,
            icon: t.awb_icons || 'fa-truck'
          };
        });

        const statusTxt = (timeline && timeline.length > 0 && timeline[0].status)
          ? timeline[0].status
          : (d.dl_status_txt || 'Transit');

        return {
          isSimulated: false,
          courierPartner: 'Franch Express',
          awbNumber,
          dl_status: d.dl_status || '0',
          statusTxt,
          origin: d.orgin || '',
          destination: d.dest || '',
          consignment: d.consignment || '',
          bk_dtm: d.bk_dtm || '',
          delv_dtm: d.delv_dtm || '',
          rawDelvDtm: d.delv_dtm || '',
          pod_image: d.pod_image || '',
          timeline
        };
      }
    }
  } catch (error) {
    console.warn(`FranchExpress live tracking fetch failed for AWB ${awbNumber}: ${error.message}`);
  }

  return null;
}

/**
 * Maps live courier API status text (and optional Delhivery StatusType)
 * into our internal Firestore deliveryStatus enum.
 */
export function mapTrackingStatusToDeliveryStatus(statusTxt, statusType = '', fallbackStatus = '') {
  const s = String(statusTxt || '').trim().toLowerCase();
  const t = String(statusType || '').trim().toUpperCase();

  if (s === 'delivered' || t === 'DL') {
    return 'Delivered';
  }
  if (s.includes('rto') || s.includes('dto') || s.includes('return') || s.includes('cancel') || t === 'RT' || t === 'CN') {
    return 'Returned';
  }
  if (s === 'out for delivery' || s === 'out of delivery' || s === 'dispatched') {
    return 'Out of Delivery';
  }
  if (s === 'reached destination') {
    return 'Reached Destination';
  }
  if (s === 'manifested' || s === 'booked' || s === 'pickup scheduled' || t === 'PP') {
    return 'Booked';
  }
  if (s.includes('holding') || s.includes('hold') || s === 'pending') {
    return 'Holding at HUB';
  }
  if (s.includes('processed & forwarded') || s.includes('forwarded') || s.includes('transit') || s.includes('in transit') || s.includes('picked up')) {
    return 'Transit';
  }

  return fallbackStatus;
}

/**
 * Parses either Delhivery ISO timestamps or FranchExpress "DD-MM-YYYY hh:mm AM/PM" strings.
 */
export function parseDeliveryDate(delvDtm) {
  if (!delvDtm) return new Date();
  try {
    const str = String(delvDtm).trim();
    const parts = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
    if (parts) {
      const day = parseInt(parts[1], 10);
      const month = parseInt(parts[2], 10) - 1;
      const year = parseInt(parts[3], 10);
      let hour = parseInt(parts[4], 10);
      const minute = parseInt(parts[5], 10);
      const ampm = parts[6];

      if (ampm) {
        if (ampm.toUpperCase() === 'PM' && hour < 12) hour += 12;
        if (ampm.toUpperCase() === 'AM' && hour === 12) hour = 0;
      }
      const d = new Date(year, month, day, hour, minute);
      return isNaN(d.getTime()) ? new Date() : d;
    }

    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? new Date() : parsed;
  } catch {
    return new Date();
  }
}

/**
 * Resolves tracking details for an AWB, falling back to simulated data on failure.
 */
export async function trackAWB(awbNumber, courierPartner = 'Franch Express') {
  if (isIndiaPost(courierPartner)) {
    return {
      isSimulated: false,
      trackingDisabled: true,
      courierPartner: 'India Post',
      awbNumber,
      dl_status: '0',
      statusTxt: 'Tracking Disabled (India Post)',
      origin: '',
      destination: '',
      consignment: '',
      bk_dtm: '',
      delv_dtm: '',
      pod_image: '',
      timeline: [],
    };
  }

  const liveData = await fetchLiveStatus(awbNumber, courierPartner);
  if (liveData) {
    return liveData;
  }
  return getSimulatedTrackingData(awbNumber);
}

function getSimulatedTrackingData(awbNumber) {
  // Deterministic simulation based on AWB number digits
  const hash = Array.from(awbNumber).reduce((acc, char) => acc + char.charCodeAt(0), 0);

  const origins = ['CHENNAI-HUB', 'COIMBATORE HUB', 'MADURAI HUB', 'SALEM HUB'];
  const destinations = ['AVADI', 'AMBATTUR', 'TAMBARAM', 'MYLAPORE', 'VELACHERY'];

  const origin = origins[hash % origins.length];
  const destination = destinations[(hash + 2) % destinations.length];

  const statusOptions = [
    { txt: 'Delivered', code: '1' },
    { txt: 'Out for Delivery', code: '0' },
    { txt: 'Reached Destination', code: '0' },
    { txt: 'Transit', code: '0' },
    { txt: 'Holding at HUB', code: '0' }
  ];

  const statusIdx = hash % statusOptions.length;
  const statusObj = statusOptions[statusIdx];

  const timeline = [];

  // Create simulated timeline based on status index
  // The higher the statusIndex, the further in the timeline it is.
  timeline.push({
    date: '2026-06-05 08:35',
    status: 'Processed & Forwarded',
    location: `${origin} → ${destination}, TN`,
    type: 'info',
    icon: 'fa-truck'
  });

  if (statusIdx >= 3) {
    timeline.push({
      date: '2026-06-06 19:14',
      status: 'Transit',
      location: `Chennai hub → ${destination}`,
      type: 'info',
      icon: 'fa-truck'
    });
  }

  if (statusIdx >= 4) {
    timeline.push({
      date: '2026-06-07 10:22',
      status: 'Holding at HUB',
      location: `${destination} HUB, TN`,
      type: 'warning',
      icon: 'fa-home'
    });
  }

  if (statusIdx >= 2 && statusIdx !== 4) {
    timeline.push({
      date: '2026-06-08 10:36',
      status: 'Reached Destination',
      location: `${destination}, TN`,
      type: 'info',
      icon: 'fa-truck'
    });
  }

  if (statusIdx >= 1 && statusIdx !== 4) {
    timeline.push({
      date: '2026-06-09 12:04',
      status: 'Out for Delivery',
      location: `${destination}-1BA, TN`,
      type: 'success',
      icon: 'fa-file-text-o'
    });
  }

  if (statusIdx === 0) {
    timeline.push({
      date: '2026-06-09 14:20',
      status: 'Delivered',
      location: `${destination}-1BA, TN`,
      type: 'success',
      icon: 'fa-check-square-o'
    });
  }

  // We want the newest events at the beginning of the array
  const sortedTimeline = [...timeline].reverse();

  return {
    isSimulated: true,
    awbNumber,
    dl_status: statusObj.code,
    statusTxt: statusObj.txt,
    origin,
    destination,
    consignment: 'MDox - 1 Nos',
    bk_dtm: '05-06-2026 1:40 AM',
    delv_dtm: statusObj.txt === 'Delivered' ? '09-06-2026 10:26 PM' : '',
    pod_image: statusObj.txt === 'Delivered' ? 'https://erpstcourier.com/img/pod/20260606/48071025984-pod.jpg' : '',
    timeline: sortedTimeline
  };
}

