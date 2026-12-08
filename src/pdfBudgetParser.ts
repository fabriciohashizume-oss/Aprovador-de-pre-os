/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  BRAZILIAN_UFS,
  MercuryBudgetMeta,
  ParsedOrder,
  ParsedOrderItem,
  matchClientInDatabase,
  parseMoneyBr,
  parsePercentBr
} from './orderParser';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfTextToken {
  x: number;
  y: number;
  str: string;
}

interface PdfLine {
  y: number;
  tokens: PdfTextToken[];
  text: string;
}

function groupTokensIntoLines(tokens: PdfTextToken[], yTolerance = 4): PdfLine[] {
  const sorted = [...tokens].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: PdfLine[] = [];

  for (const tok of sorted) {
    if (!tok.str.trim()) continue;
    const existing = lines.find(l => Math.abs(l.y - tok.y) <= yTolerance);
    if (existing) {
      existing.tokens.push(tok);
    } else {
      lines.push({ y: tok.y, tokens: [tok], text: '' });
    }
  }

  for (const line of lines) {
    line.tokens.sort((a, b) => a.x - b.x);
    line.text = line.tokens.map(t => t.str.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  return lines.sort((a, b) => b.y - a.y);
}

function normalizeHeaderLabel(label: string): string {
  return label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export async function parseMercuryBudgetPdf(
  arrayBuffer: ArrayBuffer,
  uniqueSkus: string[],
  uniqueClientes: string[]
): Promise<ParsedOrder> {
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
  const pdf = await loadingTask.promise;

  const pageTokensList: PdfTextToken[][] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const tokens: PdfTextToken[] = [];
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const str = item.str;
      if (!str || !str.trim()) continue;
      tokens.push({
        x: item.transform[4],
        y: item.transform[5],
        str: str.trim()
      });
    }
    pageTokensList.push(tokens);
  }

  const meta: MercuryBudgetMeta = {};

  // 1. Parse Page 1 metadata using left/right column separation
  if (pageTokensList.length > 0) {
    const page1Tokens = pageTokensList[0];
    const allPage1Lines = groupTokensIntoLines(page1Tokens, 4);

    // Find Y coordinate of "ITENS" section divider to separate header from items
    const itensLine = allPage1Lines.find(l => /^ITENS\b/i.test(l.text));
    const headerCutoffY = itensLine ? itensLine.y + 5 : 440;

    const headerTokens = page1Tokens.filter(t => t.y > headerCutoffY);
    const leftLines = groupTokensIntoLines(headerTokens.filter(t => t.x < 290), 4);
    const rightLines = groupTokensIntoLines(headerTokens.filter(t => t.x >= 290), 4);

    const leftText = leftLines.map(l => l.text).join('\n');
    const rightText = rightLines.map(l => l.text).join('\n');

    // Left column fields
    const orcMatch = leftText.match(/Orçamento\s+([A-Za-z0-9_-]+)/i);
    if (orcMatch) meta.orcamentoId = orcMatch[1].trim();

    const valMatch = leftText.match(/Válido até:\s*([0-9/]+)/i);
    if (valMatch) meta.validade = valMatch[1].trim();

    // Extract client name lines between CLIENTE and CÓD: / CNPJ:
    const clientBlockLines: string[] = [];
    let inClientBlock = false;
    for (const l of leftLines) {
      if (/^CLIENTE$/i.test(l.text)) {
        inClientBlock = true;
        continue;
      }
      if (inClientBlock) {
        if (/^(C[ÓO]D:|CNPJ:|IE:|Telefone:|E-mail:|ORÇAMENTO)/i.test(l.text)) {
          break;
        }
        clientBlockLines.push(l.text);
      }
    }
    if (clientBlockLines.length > 0) {
      meta.clienteNome = clientBlockLines.join(' ').replace(/\s+/g, ' ').trim();
    }

    const codMatch = leftText.match(/C[ÓO]D:\s*([A-Za-z0-9]+)/i);
    if (codMatch) meta.clienteCodigo = codMatch[1].trim();

    const cnpjMatch = leftText.match(/CNPJ:\s*([\d./-]{14,18})/);
    if (cnpjMatch) meta.clienteCnpj = cnpjMatch[1].trim();

    const ieMatch = leftText.match(/IE:\s*([A-Za-z0-9.\-]+)/i);
    if (ieMatch) meta.clienteIe = ieMatch[1].trim();

    const pagMatch = leftText.match(/Pagamento:\s*([^\n\r]+)/i);
    if (pagMatch) meta.pagamento = pagMatch[1].trim();

    const freteMatch = leftText.match(/Frete:\s*([^\n\r]+)/i);
    if (freteMatch) meta.frete = freteMatch[1].trim();

    // Right column fields
    const vendMatch = rightText.match(/Vendedor:\s*([^\n\r]+)/i);
    if (vendMatch) meta.vendedor = vendMatch[1].trim();

    const cidadeUfMatch = rightText.match(/Cidade:\s*([^/\n\r]+?)\s*\/\s*([A-Z]{2})\b/i);
    if (cidadeUfMatch) {
      meta.cidade = cidadeUfMatch[1].trim();
      const uf = cidadeUfMatch[2].toUpperCase();
      if (BRAZILIAN_UFS.includes(uf)) {
        meta.estado = uf;
      }
    } else {
      // Fallback: look for /UF anywhere in ENTREGA block
      const fallbackUf = rightText.match(/\/\s*([A-Z]{2})\b/);
      if (fallbackUf && BRAZILIAN_UFS.includes(fallbackUf[1].toUpperCase())) {
        meta.estado = fallbackUf[1].toUpperCase();
      }
    }

    const prazoMatch = rightText.match(/Prazo de entrega:\s*([^\n\r]+)/i);
    if (prazoMatch) meta.prazoEntrega = prazoMatch[1].trim();

    const totComIpiMatch = rightText.match(/Total com IPI:\s*R\$\s*([\d.,]+)/i);
    if (totComIpiMatch) meta.totalComIpi = parseMoneyBr(totComIpiMatch[1]);

    const totSemImpMatch = rightText.match(/Total s\/\s*imposto:\s*R\$\s*([\d.,]+)/i);
    if (totSemImpMatch) meta.totalSemImposto = parseMoneyBr(totSemImpMatch[1]);

    const qtdTotMatch = rightText.match(/Quantidades:\s*(\d+)\s*itens?\s*[·•\-]\s*([\d.]+)\s*pe[çc]as?/i);
    if (qtdTotMatch) {
      meta.totalItens = parseInt(qtdTotMatch[1], 10);
      meta.totalPecas = parseInt(qtdTotMatch[2].replace(/\./g, ''), 10);
    }
  }

  // 2. Parse item blocks across all pages
  const items: ParsedOrderItem[] = [];

  for (const pageTokens of pageTokensList) {
    const lines = groupTokensIntoLines(pageTokens, 4);
    let lastItemEndLineIdx = -1;

    for (let i = 0; i < lines.length; i++) {
      const colHeaderLine = lines[i];
      const upperHeader = normalizeHeaderLabel(colHeaderLine.text);

      // Identify item sub-table header row: "QUANT. PREÇO ICMS IPI MVA C/ IPI FINAL PREÇO SUGERIDO"
      if (upperHeader.includes('QUANT') && (upperHeader.includes('PRECO') || upperHeader.includes('FINAL'))) {
        if (i === 0 || i + 1 >= lines.length) continue;

        const valuesLine = lines[i + 1];

        // Walk backwards between lastItemEndLineIdx and i - 1 to find the SKU line (handling wrapped 2+ line descriptions like HC487)
        const minSearchIdx = Math.max(lastItemEndLineIdx + 1, i - 5);
        let titleStartIdx = i - 1;
        for (let k = i - 1; k >= minSearchIdx; k--) {
          const candidateLine = lines[k];
          if (/^ITENS\b|^OBSERVA|^Anotações|^Grupo Multilaser/i.test(candidateLine.text)) {
            break;
          }
          const firstTok = candidateLine.tokens[0];
          if (!firstTok) continue;
          const firstStr = firstTok.str.trim().toUpperCase();
          const isSkuColumnX = firstTok.x < 105;
          const looksLikeSku =
            uniqueSkus.some(s => s.toUpperCase() === firstStr) ||
            /^[A-Z]{1,4}\d{2,6}[A-Z0-9]*$/i.test(firstStr);

          if (isSkuColumnX || looksLikeSku) {
            titleStartIdx = k;
            break;
          }
        }

        const titleLine = lines[titleStartIdx];
        const wrappedDescLines = lines.slice(titleStartIdx + 1, i);

        // Extract SKU, Description, and Line Total from titleLine
        const titleTokens = titleLine.tokens;
        if (titleTokens.length === 0) continue;

        const rawSku = titleTokens[0].str.trim().toUpperCase();
        // Skip false positives if titleLine was a section header like "ITENS"
        if (/^ITENS$/i.test(rawSku)) continue;

        const matchedDbSku = uniqueSkus.find(s => s.toUpperCase() === rawSku);
        const sku = matchedDbSku || rawSku;

        let vlrTotal = 0;
        let descEndIdx = titleTokens.length;
        const lastTok = titleTokens[titleTokens.length - 1];
        if (lastTok && /R\$\s*[\d.,]+/i.test(lastTok.str)) {
          vlrTotal = parseMoneyBr(lastTok.str);
          descEndIdx = titleTokens.length - 1;
        }
        const firstLineDesc = titleTokens
          .slice(1, descEndIdx)
          .map(t => t.str)
          .join(' ');
        const extraDesc = wrappedDescLines
          .map(l => l.tokens.filter(t => !/^R\$\s*[\d.,]+$/i.test(t.str)).map(t => t.str).join(' '))
          .join(' ');
        const descricao = `${firstLineDesc} ${extraDesc}`.replace(/\s+/g, ' ').trim();

        // Check if vlrTotal appeared on a wrapped line
        if (vlrTotal === 0) {
          for (const wl of wrappedDescLines) {
            const moneyTok = wl.tokens.find(t => /R\$\s*[\d.,]+/i.test(t.str));
            if (moneyTok) {
              vlrTotal = parseMoneyBr(moneyTok.str);
              break;
            }
          }
        }

        lastItemEndLineIdx = i + 1;

        // Map valuesLine tokens to colHeaderLine tokens by nearest X coordinate
        const headerCols = colHeaderLine.tokens.map(ht => ({
          label: normalizeHeaderLabel(ht.str),
          x: ht.x
        }));

        const mappedValues: Record<string, string> = {};
        for (const valTok of valuesLine.tokens) {
          let nearestCol = headerCols[0];
          let minDist = Infinity;
          for (const hc of headerCols) {
            const dist = Math.abs(valTok.x - hc.x);
            if (dist < minDist) {
              minDist = dist;
              nearestCol = hc;
            }
          }
          if (nearestCol) {
            mappedValues[nearestCol.label] = mappedValues[nearestCol.label]
              ? `${mappedValues[nearestCol.label]} ${valTok.str}`
              : valTok.str;
          }
        }

        // Helper to lookup mapped column value flexibly
        const getColVal = (matchers: string[]): string => {
          for (const [k, v] of Object.entries(mappedValues)) {
            if (matchers.some(m => k === m || k.includes(m))) {
              return v;
            }
          }
          return '';
        };

        // Positional fallback array from valuesLine
        const valStrings = valuesLine.tokens.map(t => t.str);

        const rawQtd = getColVal(['QUANT']) || valStrings[0] || '';
        const rawPrecoBase = mappedValues['PRECO'] || valStrings[1] || '';
        const rawIcms = getColVal(['ICMS']) || valStrings[2] || '';
        const rawIpi = getColVal(['IPI']) && !mappedValues['C/ IPI']?.includes(getColVal(['IPI']))
          ? (mappedValues['IPI'] || valStrings[3] || '')
          : (mappedValues['IPI'] || valStrings[3] || '');
        const rawMva = getColVal(['MVA']) || valStrings[4] || '';
        const rawComIpi = getColVal(['C/ IPI', 'C/IPI']) || valStrings[5] || '';
        const rawFinal = getColVal(['FINAL']) || valStrings[6] || '';
        const rawSugerido = getColVal(['SUGERIDO']) || valStrings[7] || '';

        const qtd = parseInt(rawQtd.replace(/\D/g, ''), 10) || 0;
        const precoBase = parseMoneyBr(rawPrecoBase);
        const icms = parsePercentBr(rawIcms);
        const ipi = parsePercentBr(rawIpi);
        const mva = parsePercentBr(rawMva);
        const precoComIpi = parseMoneyBr(rawComIpi) || precoBase;
        const precoFinal = parseMoneyBr(rawFinal) || precoComIpi || precoBase;
        const precoSugerido = parseMoneyBr(rawSugerido);

        if (sku && (qtd > 0 || precoFinal > 0)) {
          items.push({
            sku,
            descricao,
            qtd: qtd || 1,
            precoBase,
            icms,
            ipi,
            mva,
            precoComIpi,
            precoFinal,
            precoSugerido,
            vpx: 0,
            vlrTotal: vlrTotal || (qtd * precoFinal),
            rawLine: titleLine.text
          });
        }

        i++; // skip valuesLine
      }
    }
  }

  const rawClient = meta.clienteNome || '';
  const matchedClient = matchClientInDatabase(rawClient, uniqueClientes, meta.clienteCodigo);

  return {
    rawClient,
    decodedClient: matchedClient || rawClient,
    vpcGlobal: 0,
    estado: meta.estado,
    sourceType: 'MERCURY_PDF',
    budgetMeta: meta,
    items
  };
}
