'use strict';

const { Document, HeadingLevel, Packer, Paragraph } = require('docx');
const PDFDocument = require('pdfkit');
const { strToU8, zipSync } = require('fflate');

function numericAmount(value, divisor) {
  const raw = BigInt(value || 0);
  if (Number.isSafeInteger(Number(raw))) return Number(raw) / divisor;
  const base = BigInt(divisor);
  const decimalPlaces = String(divisor).length - 1;
  return `${raw / base}.${String(raw % base).padStart(decimalPlaces, '0')}`;
}

function dateTime(value) {
  if (!value) return '';
  return value instanceof Date ? value.toISOString() : String(value);
}

function reportSections(report) {
  const summary = report.summary;
  const tables = [
    {
      name: 'Summary',
      rows: [
        ['Metric', 'Value'],
        ['Report period (Malawi time)', `${report.from} to ${report.to}`],
        ['Forecast usage period', `${report.fuel.range.from} to ${report.fuel.range.to}`],
        ['Matched paid orders', Number(summary.paid_orders)],
        ['Matched payment records gross (MWK)', numericAmount(summary.matched_gross_tambala, 100)],
        ['Matched paid-order fuel volume (litres)', numericAmount(summary.prepaid_litres_milli, 1000)],
        ['Reserved vouchers in paid orders', Number(summary.currently_reserved)],
        ['Recorded redemptions', Number(summary.redemptions)],
        ['Redeemed fuel volume (litres)', numericAmount(summary.redeemed_litres_milli, 1000)],
        ['Externally recorded full refunds', Number(summary.externally_recorded_refunds)],
        ['Refund records total (MWK)', numericAmount(summary.refunds_tambala, 100)],
        ['Manager-entered fuel usage records', Number(summary.manager_usage_entries)],
        ['Audit events', Number(summary.audit_events)],
        ['Reconciliation note', 'Records are system snapshots; provider settlement is not connected.']
      ]
    },
    {
      name: 'Prepaid orders',
      rows: [
        ['Paid at', 'Order', 'Customer', 'Station', 'Fuel', 'Package', 'Litres', 'Amount (MWK)', 'Provider', 'Provider reference', 'Voucher', 'Voucher status', 'Reserved by', 'Reserved at'],
        ...report.prepaidOrders.map((row) => [
          dateTime(row.paid_at), row.order_reference, row.customer_name, row.station_name,
          row.fuel_grade, row.package_name, numericAmount(row.litres_milli, 1000),
          numericAmount(row.total_tambala, 100), row.provider, row.provider_reference,
          row.voucher_reference || '', row.reservation_status, row.reserved_by || '', dateTime(row.reserved_at)
        ])
      ]
    },
    {
      name: 'Redemptions',
      rows: [
        ['Redeemed at', 'Voucher', 'Order', 'Station', 'Fuel', 'Attendant', 'Litres', 'Record type'],
        ...report.redemptions.map((row) => [
          dateTime(row.redeemed_at), row.voucher_reference, row.order_reference, row.station_name,
          row.fuel_grade, row.attendant_name, numericAmount(row.litres_milli, 1000), row.record_type
        ])
      ]
    },
    {
      name: 'Fuel usage',
      rows: [
        ['Date', 'Station', 'Station code', 'Fuel', 'Manager-entered litres'],
        ...report.usage.map((row) => [row.day, row.station_name, row.station_code, row.grade, numericAmount(row.litres_milli, 1000)])
      ]
    },
    {
      name: 'Forecasts',
      rows: [
        ['Station', 'Fuel', 'Last reading (litres)', 'Measured at', 'Recorded sample days', 'Average daily use (litres)', 'Estimated empty at (UTC)', 'Forecast status'],
        ...report.fuel.stations.flatMap((station) => station.grades.map(({ grade, stock, forecast }) => [
          station.name, grade, stock ? numericAmount(stock.litres_milli, 1000) : '',
          stock ? dateTime(stock.measured_at) : '', forecast.sampleDays,
          forecast.averageMilli === null ? '' : numericAmount(Math.round(forecast.averageMilli), 1000),
          forecast.estimatedEmptyAt || '', forecast.reason || 'estimate available'
        ]))
      ]
    },
    {
      name: 'Refunds',
      rows: [
        ['Recorded at', 'Order', 'Station', 'External reference', 'Amount (MWK)', 'Reason'],
        ...report.refunds.map((row) => [
          dateTime(row.recorded_at), row.order_reference, row.station_name, row.external_reference,
          numericAmount(row.amount_tambala, 100), row.reason
        ])
      ]
    },
    {
      name: 'Loyalty progress',
      rows: [
        ['Customer', 'Points balance', 'Targets reached', 'Points toward next target'],
        ...report.loyalty.progress.map((row) => [
          row.full_name, row.points_balance, row.rewards_reached, row.points_into_target
        ])
      ]
    },
    {
      name: 'Audit events',
      rows: [
        ['Created at', 'Actor', 'Action', 'Subject type', 'Subject ID', 'Details'],
        ...report.audit.map((row) => [
          dateTime(row.created_at), row.actor_name || 'System', row.action,
          row.subject_type, row.subject_id || '', row.details
        ])
      ]
    }
  ];
  return tables;
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnName(index) {
  let value = index + 1;
  let name = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function worksheetXml(rows) {
  const body = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      const reference = `${columnName(columnIndex)}${rowIndex + 1}`;
      if (typeof value === 'number' && Number.isFinite(value)) {
        return `<c r="${reference}"><v>${value}</v></c>`;
      }
      return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
    }).join('');
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}

function createExcel(report) {
  const sheets = reportSections(report);
  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    ...sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`),
    '</Types>'
  ].join('');
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((sheet, index) => `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets></workbook>`;
  const workbookRelationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')}</Relationships>`;
  const files = {
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(workbookRelationships)
  };
  sheets.forEach((sheet, index) => {
    files[`xl/worksheets/sheet${index + 1}.xml`] = strToU8(worksheetXml(sheet.rows));
  });
  return Buffer.from(zipSync(files));
}

async function createWord(report) {
  const children = [
    new Paragraph({ text: 'Fuel system report', heading: HeadingLevel.TITLE }),
    new Paragraph({ text: `Report period (Malawi time): ${report.from} to ${report.to}` }),
    new Paragraph({ text: 'Payment records are not a provider settlement reconciliation. Fuel usage is manager-entered.' })
  ];
  for (const section of reportSections(report)) {
    children.push(new Paragraph({ text: section.name, heading: HeadingLevel.HEADING_1 }));
    for (const row of section.rows) children.push(new Paragraph({ text: row.map((value) => String(value ?? '')).join(' | ') }));
  }
  return Packer.toBuffer(new Document({ sections: [{ children }] }));
}

function createPdf(report) {
  return new Promise((resolve, reject) => {
    const document = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    document.on('data', (chunk) => chunks.push(chunk));
    document.on('end', () => resolve(Buffer.concat(chunks)));
    document.on('error', reject);
    document.fontSize(18).text('Fuel system report');
    document.moveDown(0.3);
    document.fontSize(9).text(`Report period (Malawi time): ${report.from} to ${report.to}`);
    document.text('Payment records are not a provider settlement reconciliation. Fuel usage is manager-entered.');
    for (const section of reportSections(report)) {
      document.moveDown(0.7);
      document.fontSize(13).text(section.name);
      document.moveDown(0.2);
      document.fontSize(7);
      for (const row of section.rows) document.text(row.map((value) => String(value ?? '')).join(' | '), { width: 510 });
    }
    document.end();
  });
}

async function createReportExport(format, report) {
  if (format === 'word') {
    return {
      body: await createWord(report),
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      extension: 'docx'
    };
  }
  if (format === 'excel') {
    return {
      body: createExcel(report),
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      extension: 'xlsx'
    };
  }
  if (format === 'pdf') {
    return { body: await createPdf(report), contentType: 'application/pdf', extension: 'pdf' };
  }
  return null;
}

module.exports = { createReportExport, reportSections, createExcel, createPdf, createWord };
