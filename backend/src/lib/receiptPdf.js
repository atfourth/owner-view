// Minimal dependency-free PDF payment receipt (A5-ish, print friendly).
// Helvetica has no rupee glyph, so amounts use "Rs." formatting.

function esc(s) {
  return String(s ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

export function inr(n) {
  return `Rs. ${Number(n || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function buildReceiptPdf(r) {
  const lines = [];
  const text = (x, y, size, str, bold = false) =>
    lines.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${esc(str)}) Tj ET`);
  const rule = (y) => lines.push(`0.85 g 40 ${y} 515 0.7 re f 0 g`);

  text(40, 770, 20, r.gymName, true);
  if (r.gymContact) text(40, 752, 10, r.gymContact);
  text(430, 770, 13, 'PAYMENT RECEIPT', true);
  rule(738);

  text(40, 716, 10, `Receipt No: ${r.receiptNumber}`);
  text(330, 716, 10, `Date: ${r.paymentDate}`);
  text(40, 698, 10, `Member: ${r.memberName}`, true);
  if (r.memberPhone) text(330, 698, 10, `Phone: ${r.memberPhone}`);
  if (r.planName) text(40, 680, 10, `Membership plan: ${r.planName}`);
  rule(664);

  const rows = [
    ['Total membership amount', inr(r.totalAmount)],
    ['Previously paid', inr(r.previouslyPaid)],
    ['Amount received now', inr(r.amountReceived)],
    ['Remaining balance', inr(r.remainingBalance)],
  ];
  let y = 640;
  for (const [label, value] of rows) {
    const bold = label === 'Amount received now';
    text(40, y, 11, label, bold);
    text(430, y, 11, value, bold);
    y -= 22;
  }
  rule(y + 8);
  y -= 16;
  text(40, y, 10, `Payment method: ${String(r.method || 'cash').replace('_', ' ')}`);
  if (r.reference) {
    y -= 18;
    text(40, y, 10, `Reference: ${r.reference}`);
  }
  y -= 34;
  text(40, y, 10, 'Thank you for your payment.', true);
  y -= 16;
  text(40, y, 8, 'This receipt records a payment received directly by the gym and confirmed by the gym owner.');

  const content = lines.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

// Multi-page plain-text PDF (data export).
export function buildTextPdf(title, rows) {
  const perPage = 48, pages = [];
  for (let i = 0; i < rows.length; i += perPage) pages.push(rows.slice(i, i + perPage));
  if (!pages.length) pages.push([]);
  const pageObjs = pages.map((page, pi) => {
    const lines = [`BT /F2 15 Tf 40 800 Td (${esc(title)}) Tj ET`];
    let y = 772;
    for (const row of page) {
      const bold = row.startsWith('## ');
      lines.push(`BT /${bold ? 'F2' : 'F1'} ${bold ? 12 : 9} Tf 40 ${y} Td (${esc(bold ? row.slice(3) : row)}) Tj ET`);
      y -= bold ? 20 : 14;
    }
    return lines.join('\n');
  });
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>'];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pageObjs.forEach((content, i) => {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${fontId} 0 R /F2 ${fontId + 1} 0 R >> >> >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  });
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  let pdf = '%PDF-1.4\n'; const offsets = [];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

// Tabular PDF: sections = [{title, columns:[{label,x}], rows:[[cell,...]]}]
export function buildTablePdf(title, subtitle, sections) {
  const pages = [[]];
  const push = item => { if (pages[pages.length-1].length >= 40) pages.push([]); pages[pages.length-1].push(item); };
  for (const sec of sections) {
    push({type:'section', text:sec.title});
    push({type:'header', cells:sec.columns});
    if (!sec.rows.length) push({type:'row', cells:[{text:'No records', x:40}]});
    for (const row of sec.rows) push({type:'row', cells:row.map((text,i)=>({text:String(text??'-').slice(0,38), x:sec.columns[i].x}))});
    push({type:'gap'});
  }
  const pageObjs = pages.map(page => {
    const lines = [`BT /F2 17 Tf 40 805 Td (${esc(title)}) Tj ET`,
      `BT /F1 10 Tf 40 788 Td (${esc(subtitle)}) Tj ET`, '0.85 g 40 780 515 0.7 re f 0 g'];
    let y = 758;
    for (const item of page) {
      if (item.type==='gap') { y -= 10; continue; }
      if (item.type==='section') { lines.push(`BT /F2 13 Tf 40 ${y} Td (${esc(item.text)}) Tj ET`); y -= 20; continue; }
      const bold = item.type==='header';
      for (const c of item.cells) lines.push(`BT /${bold?'F2':'F1'} 9 Tf ${c.x} ${y} Td (${esc(c.text)}) Tj ET`);
      y -= 15;
      if (bold) { lines.push(`0.9 g 40 ${y+3} 515 0.5 re f 0 g`); }
    }
    return lines.join('\n');
  });
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>'];
  const kids = pages.map((_,i)=>`${3+i*2} 0 R`).join(' ');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length*2;
  pageObjs.forEach((content,i)=>{
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${4+i*2} 0 R /Resources << /Font << /F1 ${fontId} 0 R /F2 ${fontId+1} 0 R >> >> >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  });
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  let pdf='%PDF-1.4\n'; const offsets=[];
  objects.forEach((body,i)=>{offsets.push(Buffer.byteLength(pdf)); pdf+=`${i+1} 0 obj\n${body}\nendobj\n`;});
  const xrefAt=Buffer.byteLength(pdf);
  pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf+=`${String(off).padStart(10,'0')} 00000 n \n`;
  pdf+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(pdf,'utf8');
}
