/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ParsedOrderItem {
  sku: string;
  descricao?: string;
  qtd: number;
  precoBase?: number; // PREÇO (sem IPI)
  icms?: number; // ICMS (%)
  ipi?: number; // IPI (%)
  mva?: number; // MVA (%)
  precoComIpi?: number; // C/ IPI
  precoFinal: number; // FINAL (com IPI/ST) or Preço NF
  precoSugerido?: number; // PREÇO SUGERIDO
  vpx: number; // e.g., 3.0 for 3.00%
  vlrTotal: number;
  rawLine?: string;
}

export interface MercuryBudgetMeta {
  orcamentoId?: string;
  clienteNome?: string;
  clienteCodigo?: string;
  clienteCnpj?: string;
  clienteIe?: string;
  cidade?: string;
  estado?: string;
  vendedor?: string;
  pagamento?: string;
  frete?: string;
  prazoEntrega?: string;
  validade?: string;
  totalComIpi?: number;
  totalSemImposto?: number;
  totalItens?: number;
  totalPecas?: number;
}

export interface ParsedOrder {
  rawClient: string;
  decodedClient: string;
  vpcGlobal: number;
  estado?: string;
  sourceType?: 'PORTAL' | 'MERCURY_PDF' | 'MERCURY_TEXT';
  budgetMeta?: MercuryBudgetMeta;
  items: ParsedOrderItem[];
}

export const BRAZILIAN_UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO',
  'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI',
  'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'
];

// Helper to sanitize and parse Brazilian currency format (e.g., "R$ 102,32" or "1.240,50")
export function parseMoneyBr(val: string): number {
  if (!val) return 0;
  let clean = val.replace(/[^\d,.-]/g, '').trim();
  
  // Format like "1.234,56"
  if (clean.includes('.') && clean.includes(',')) {
    clean = clean.replace(/\./g, '').replace(/,/g, '.');
  } else if (clean.includes(',')) {
    // Format like "102,32"
    clean = clean.replace(/,/g, '.');
  }
  
  const parsed = parseFloat(clean);
  return isNaN(parsed) ? 0 : parsed;
}

// Helper to sanitize and parse percentage values (e.g., "3.5%" or "3,00%")
export function parsePercentBr(val: string): number {
  if (!val) return 0;
  let clean = val.replace('%', '').replace(/[^\d,.-]/g, '').trim();
  if (clean.includes(',')) {
    clean = clean.replace(/,/g, '.');
  }
  const parsed = parseFloat(clean);
  return isNaN(parsed) ? 0 : parsed;
}

// Smart client matcher against database client list
export function matchClientInDatabase(
  rawClientName: string,
  uniqueClientes: string[],
  clienteCodigo?: string
): string {
  if (!uniqueClientes || uniqueClientes.length === 0) return '';

  // 1. Try matching by client code if provided (with or without leading zeros)
  if (clienteCodigo) {
    const cleanCode = clienteCodigo.replace(/\D/g, '');
    const noZeroCode = cleanCode.replace(/^0+/, '');
    if (cleanCode) {
      const byCode = uniqueClientes.find(c => {
        const upper = c.toUpperCase();
        return upper.includes(cleanCode) || (noZeroCode.length >= 4 && upper.includes(noZeroCode));
      });
      if (byCode) return byCode;
    }
  }

  if (!rawClientName) return '';

  const normalizeText = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normRaw = normalizeText(rawClientName);

  // 2. Direct substring match
  const direct = uniqueClientes.find(c => {
    const normC = normalizeText(c);
    return normRaw.includes(normC) || normC.includes(normRaw);
  });
  if (direct) return direct;

  // 3. Match numeric prefix code embedded in raw name
  const codeMatch = rawClientName.match(/\d{5,}/);
  if (codeMatch) {
    const byEmbeddedCode = uniqueClientes.find(c => c.includes(codeMatch[0]));
    if (byEmbeddedCode) return byEmbeddedCode;
  }

  // 4. Token overlap match (ignore generic suffixes like LTDA, S/A, DE, DOS)
  const stopWords = new Set(['LTDA', 'SA', 'S', 'A', 'EIRELI', 'ME', 'EPP', 'DE', 'DA', 'DO', 'DOS', 'DAS', 'E']);
  const rawTokens = normRaw.split(' ').filter(t => t.length >= 3 && !stopWords.has(t));
  if (rawTokens.length >= 2) {
    let bestMatch = '';
    let bestScore = 0;

    for (const c of uniqueClientes) {
      const cNorm = normalizeText(c);
      const cNoSpace = cNorm.replace(/\s+/g, '');
      let hits = 0;
      for (const tok of rawTokens) {
        if (cNorm.includes(tok) || cNoSpace.includes(tok)) {
          hits++;
        }
      }
      const score = hits / rawTokens.length;
      if (hits >= 2 && score >= 0.6 && score > bestScore) {
        bestScore = score;
        bestMatch = c;
      }
    }
    if (bestMatch) return bestMatch;
  }

  return '';
}

// Helper to extract VPX from subline or combined row cells from portal tables
export function extractVpxFromSublineCells(subCellsInput: string[], vpxHeaderIdx: number = -1): number {
  const subCells = subCellsInput.map(c => c.trim());

  // 1. Header index match if specified and valid
  if (vpxHeaderIdx !== -1 && vpxHeaderIdx < subCells.length) {
    const val = subCells[vpxHeaderIdx];
    if (val && val !== '---' && val !== '-' && val !== '—') {
      const parsed = parsePercentBr(val);
      if (parsed >= 0) return parsed;
    }
  }

  // 2. Portal layout subline search relative to 'Portfólio' or 'Foco' column
  // Subline structure: [0: MCE] [1: Tipo de Foco] [2: MCE Target] [3: MCE M-1] [4: VPX] [5: Comis. Tot.] ...
  const focoIdx = subCells.findIndex(c => /portfólio|portfolio|foco/i.test(c));
  if (focoIdx !== -1 && focoIdx + 3 < subCells.length) {
    const candidate = subCells[focoIdx + 3];
    if (candidate && candidate !== '---' && candidate !== '-' && candidate !== '—') {
      const parsed = parsePercentBr(candidate);
      if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
  }

  // 3. Relative search after '---' (which is MCE M-1 column)
  const dashIdx = subCells.findIndex(c => c === '---' || c === '—');
  if (dashIdx !== -1 && dashIdx + 1 < subCells.length) {
    const candidate = subCells[dashIdx + 1];
    if (candidate && candidate !== '---' && candidate !== '-' && candidate !== '—') {
      const parsed = parsePercentBr(candidate);
      if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
  }

  // 4. Portal layout standard index (Index 4 = VPX)
  if (subCells.length >= 5) {
    const candidate = subCells[4];
    if (candidate && candidate !== '---' && candidate !== '-' && candidate !== '—') {
      if (candidate.includes('%') || /^\d+(?:[.,]\d+)?$/.test(candidate)) {
        const parsed = parsePercentBr(candidate);
        if (!isNaN(parsed) && parsed >= 0) return parsed;
      }
    }
  }

  // 5. Percentages array fallback in subline:
  // e.g. [MCE %] [MCE Target %] [VPX %] [Comis Tot %] [Mkup %]
  const pctCells = subCells.filter(c => c.includes('%'));
  if (pctCells.length >= 3) {
    // Usually 3rd percentage in subline is VPX (index 2)
    return parsePercentBr(pctCells[2]);
  } else if (pctCells.length === 2) {
    return parsePercentBr(pctCells[1]);
  } else if (pctCells.length === 1) {
    return parsePercentBr(pctCells[0]);
  }

  return 0;
}

// Parse text copied directly from a Mercury Budget PDF
export function parseMercuryQuoteText(
  text: string,
  uniqueSkus: string[],
  uniqueClientes: string[]
): ParsedOrder | null {
  const isMercury =
    (/Orçamento\s+[A-Za-z0-9_-]+/i.test(text) || /Gerado pelo Mercury/i.test(text)) &&
    /QUANT\./i.test(text) &&
    /PRE[ÇC]O/i.test(text);

  if (!isMercury) return null;

  const meta: MercuryBudgetMeta = {};

  const orcMatch = text.match(/Orçamento\s+([A-Za-z0-9_-]+)/i);
  if (orcMatch) meta.orcamentoId = orcMatch[1].trim();

  const valMatch = text.match(/Válido até:\s*([0-9/]+)/i);
  if (valMatch) meta.validade = valMatch[1].trim();

  const vendMatch = text.match(/Vendedor:\s*([^\n\r]+)/i);
  if (vendMatch) meta.vendedor = vendMatch[1].trim();

  const codMatch = text.match(/C[ÓO]D:\s*([0-9A-Za-z]+)/i);
  if (codMatch) meta.clienteCodigo = codMatch[1].trim();

  const cnpjMatch = text.match(/CNPJ:\s*([\d./-]{14,18})/);
  if (cnpjMatch) meta.clienteCnpj = cnpjMatch[1].trim();

  const ieMatch = text.match(/IE:\s*([0-9.\-A-Za-z]+)/i);
  if (ieMatch) meta.clienteIe = ieMatch[1].trim();

  const cidadeUfMatch = text.match(/Cidade:\s*([^/\n\r]+?)\s*\/\s*([A-Z]{2})\b/i);
  if (cidadeUfMatch) {
    meta.cidade = cidadeUfMatch[1].trim();
    meta.estado = cidadeUfMatch[2].toUpperCase();
  }

  const pagMatch = text.match(/Pagamento:\s*([^\n\r]+)/i);
  if (pagMatch) meta.pagamento = pagMatch[1].trim();

  const freteMatch = text.match(/Frete:\s*([^\n\r]+)/i);
  if (freteMatch) meta.frete = freteMatch[1].trim();

  const prazoMatch = text.match(/Prazo de entrega:\s*([^\n\r]+)/i);
  if (prazoMatch) meta.prazoEntrega = prazoMatch[1].trim();

  const totComIpiMatch = text.match(/Total com IPI:\s*R\$\s*([\d.,]+)/i);
  if (totComIpiMatch) meta.totalComIpi = parseMoneyBr(totComIpiMatch[1]);

  const totSemImpMatch = text.match(/Total s\/\s*imposto:\s*R\$\s*([\d.,]+)/i);
  if (totSemImpMatch) meta.totalSemImposto = parseMoneyBr(totSemImpMatch[1]);

  const qtdTotMatch = text.match(/Quantidades:\s*(\d+)\s*itens?\s*[·•\-]\s*([\d.]+)\s*pe[çc]as?/i);
  if (qtdTotMatch) {
    meta.totalItens = parseInt(qtdTotMatch[1], 10);
    meta.totalPecas = parseInt(qtdTotMatch[2].replace(/\./g, ''), 10);
  }

  // Extract client name between CLIENTE and CÓD:
  const clienteBlockMatch = text.match(/CLIENTE\s*\r?\n([\s\S]*?)(?=C[ÓO]D:|CNPJ:|ENTREGA)/i);
  if (clienteBlockMatch) {
    const clientLines = clienteBlockMatch[1]
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !/^ENTREGA$/i.test(l) && !/RUA |AV |AVENIDA |BAIRRO:/i.test(l));
    if (clientLines.length > 0) {
      meta.clienteNome = clientLines.join(' ').replace(/\s+/g, ' ').trim();
    }
  }

  // Parse items using regex/line blocks:
  // Each item starts with "<SKU> <DESC> R$ <TOTAL>" followed by "QUANT. ... PREÇO SUGERIDO" and values
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const items: ParsedOrderItem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Look ahead for QUANT. on next line (or few lines)
    if (/^QUANT\.?/i.test(line) && i > 0) {
      // Walk backwards up to 4 lines to find the SKU header line (supports wrapped descriptions like HC487)
      let headerIdx = -1;
      for (let k = i - 1; k >= Math.max(0, i - 4); k--) {
        const cand = lines[k];
        if (/^PRE[ÇC]O SUGERIDO$/i.test(cand) || /^R\$\s*[\d.,]+$/.test(cand)) {
          if (k === i - 1) continue;
        }
        const firstTok = cand.split(/\s+/)[0]?.toUpperCase() || '';
        const isSku =
          uniqueSkus.some(s => s.toUpperCase() === firstTok) ||
          /^[A-Z]{1,4}\d{2,6}[A-Z0-9]*$/i.test(firstTok);
        if (isSku && cand.length > firstTok.length + 2) {
          headerIdx = k;
          break;
        }
      }
      if (headerIdx === -1) continue;

      const blockHeaderText = lines.slice(headerIdx, i).join(' ').replace(/\s+/g, ' ').trim();
      const totalMatch = blockHeaderText.match(/R\$\s*([\d.,]+)\s*$/);
      const firstSpaceIdx = blockHeaderText.search(/\s/);
      if (firstSpaceIdx === -1) continue;

      const rawSku = blockHeaderText.slice(0, firstSpaceIdx).trim().toUpperCase();
      const matchedDbSku = uniqueSkus.find(s => s.toUpperCase() === rawSku);
      const sku = matchedDbSku || rawSku;
      const vlrTotal = totalMatch ? parseMoneyBr(totalMatch[1]) : 0;
      const descricao = blockHeaderText
        .slice(firstSpaceIdx + 1, totalMatch ? totalMatch.index : undefined)
        .replace(/R\$\s*[\d.,]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      // Collect all tokens between QUANT. line and the next item header or footer
      const blockTokens: string[] = [];
      let j = i;
      while (j < lines.length) {
        const cur = lines[j];
        if (
          j > i &&
          (/^[A-Z0-9_-]{3,20}\s+.+?\s+R\$\s*[\d.,]+$/i.test(cur) ||
            /^[A-Z]{1,4}\d{2,6}[A-Z0-9]*\s+.+/i.test(cur))
        ) {
          break;
        }
        if (/Grupo Multilaser|Documento sem valor fiscal|Gerado pelo Mercury/i.test(cur)) {
          break;
        }
        blockTokens.push(cur);
        j++;
      }

      const blockText = blockTokens.join(' ');
      // Extract values in order from blockText
      const qtdValMatch = blockText.match(/QUANT\.?\s+(\d+)/i) || blockTokens.find(t => /^\d+$/.test(t))?.match(/^(\d+)$/);
      const moneyMatches = [...blockText.matchAll(/R\$\s*([\d.,]+)/g)].map(m => parseMoneyBr(m[1]));
      const pctMatches = [...blockText.matchAll(/([\d.,]+)\s*%/g)].map(m => parsePercentBr(m[1]));

      const qtd = qtdValMatch ? parseInt(qtdValMatch[1], 10) : 0;
      const precoBase = moneyMatches[0] ?? 0;
      const precoComIpi = moneyMatches[1] ?? precoBase;
      const precoFinal = moneyMatches[2] ?? precoComIpi;
      const precoSugerido = moneyMatches[3] ?? 0;

      const icms = pctMatches[0] ?? 0;
      const ipi = pctMatches[1] ?? 0;
      const mva = pctMatches[2] ?? 0;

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
          rawLine: blockHeaderText
        });
      }

      i = j - 1;
    }
  }

  if (items.length === 0) return null;

  const rawClient = meta.clienteNome || '';
  const matchedClient = matchClientInDatabase(rawClient, uniqueClientes, meta.clienteCodigo);

  return {
    rawClient,
    decodedClient: matchedClient || rawClient,
    vpcGlobal: 0,
    estado: meta.estado,
    sourceType: 'MERCURY_TEXT',
    budgetMeta: meta,
    items
  };
}

// Main parser function for order pastes
export function parsePastedOrder(text: string, uniqueSkus: string[], uniqueClientes: string[]): ParsedOrder {
  if (!text) {
    return {
      rawClient: '',
      decodedClient: '',
      vpcGlobal: 0,
      items: []
    };
  }

  // First try Mercury quote text parser
  const mercuryParsed = parseMercuryQuoteText(text, uniqueSkus, uniqueClientes);
  if (mercuryParsed && mercuryParsed.items.length > 0) {
    return mercuryParsed;
  }

  const result: ParsedOrder = {
    rawClient: '',
    decodedClient: '',
    vpcGlobal: 0,
    sourceType: 'PORTAL',
    items: []
  };

  const lines = text.split(/\r?\n/);
  
  // Heuristic header indexes mapped if a header row is found
  let codeColIdx = -1;
  let qtdColIdx = -1;
  let priceColIdx = -1;
  let vpxColIdx = -1;
  let hasHeaders = false;

  // Track lines that contain data rows
  for (let i = 0; i < lines.length; i++) {
    const origLine = lines[i];
    const line = origLine.trim();
    if (!line) continue;

    // 1. Parse top meta parameters if found
    if (/Nome\s+Fantasia:/i.test(line)) {
      const clientMatch = line.match(/Nome\s+Fantasia:\s*([^\n\t\r|•⊟⊞]+)/i);
      if (clientMatch) {
        result.rawClient = clientMatch[1].trim();
        const found = matchClientInDatabase(result.rawClient, uniqueClientes);
        result.decodedClient = found || result.rawClient;
      }
    }

    if (/VPC\s+Contratual:/i.test(line)) {
      const vpcMatch = line.match(/VPC\s+Contratual:\s*([^\n\t\r|•⊟⊞]+)/i);
      if (vpcMatch) {
        const vpcRaw = vpcMatch[1].trim();
        if (vpcRaw && vpcRaw !== '—' && vpcRaw !== '-') {
          result.vpcGlobal = parsePercentBr(vpcRaw);
        }
      }
    }

    // 2. Detect headers row to bind dynamic columns if table is copied with headers
    let cols = line.split(/\t+/);
    if (cols.length < 4) {
      cols = line.split(/\s{2,}/);
    }
    if (cols.length < 4 && line.includes(' ')) {
      const tempCols = line.split(/\s+/).filter(Boolean);
      if (tempCols.length >= 4) {
        cols = tempCols;
      }
    }

    if (cols.length >= 4) {
      const lowerCols = cols.map(c => c.toLowerCase());
      const hasCode = lowerCols.some(c => c.includes('código') || c.includes('codigo') || c.includes('sku'));
      const hasQtd = lowerCols.some(c => c.includes('qtd') || c.includes('quantidade') || c.includes('qnt'));
      const hasPrice = lowerCols.some(c => c.includes('preço final') || c.includes('preco final') || c.includes('preço liq') || c.includes('preco liq') || c.includes('unit'));
      
      if (hasCode && (hasQtd || hasPrice)) {
        codeColIdx = lowerCols.findIndex(c => c.includes('código') || c.includes('codigo') || c.includes('sku'));
        qtdColIdx = lowerCols.findIndex(c => c.includes('qtd') || c.includes('quantidade') || c.includes('qnt'));
        
        const finalPriceIdx = lowerCols.findIndex(c => c.includes('preço final') || c.includes('preco final'));
        if (finalPriceIdx !== -1) {
          priceColIdx = finalPriceIdx;
        } else {
          priceColIdx = lowerCols.findIndex(c => c.includes('preço') || c.includes('preco') || c.includes('vlr. unit') || c.includes('vlr unit') || c.includes('unit'));
        }
        
        const foundVpx = lowerCols.findIndex(c => c.trim() === 'vpx' || (c.includes('vpx') && !c.includes('comis')));
        if (foundVpx !== -1) {
          vpxColIdx = foundVpx;
        } else {
          vpxColIdx = lowerCols.findIndex(c => c.includes('verba') && !c.includes('comis'));
        }
        hasHeaders = true;
        continue;
      }
    }

    // 3. Process data row containing an SKU item
    let cells = line.split(/\t/);
    if (cells.length < 3) {
      cells = line.split(/\s{2,}/);
    }
    if (cells.length < 3 && line.includes(' ')) {
      cells = line.split(/\s+/);
    }
    
    if (cells.length >= 3) {
      let sku = '';
      let skuCellIdx = -1;

      for (let cellIdx = 0; cellIdx < cells.length; cellIdx++) {
        const cellVal = cells[cellIdx].trim();
        const matchedDbSku = uniqueSkus.find(s => s.toUpperCase() === cellVal.toUpperCase());
        if (matchedDbSku) {
          sku = matchedDbSku;
          skuCellIdx = cellIdx;
          break;
        }
      }

      if (!sku) {
        for (let cellIdx = 0; cellIdx < cells.length; cellIdx++) {
          const cellVal = cells[cellIdx].trim();
          if (/^(?:HC\d+|SKU-\d+)\w*$/i.test(cellVal)) {
            sku = cellVal.toUpperCase();
            skuCellIdx = cellIdx;
            break;
          }
        }
      }

      if (sku && skuCellIdx !== -1) {
        let qtd = 0;
        let precoFinal = 0;
        let vpx = 0;
        let vlrTotal = 0;

        let sublineVpx = 0;
        let hasSubline = false;
        
        if (i + 1 < lines.length) {
          const nextOrigLine = lines[i + 1];
          const nextLine = nextOrigLine.trim();
          
          if (nextLine) {
            let nextHasSku = false;
            let nextCells = nextLine.split(/\t/);
            if (nextCells.length < 2) nextCells = nextLine.split(/\s{2,}/);
            if (nextCells.length < 2 && nextLine.includes(' ')) nextCells = nextLine.split(/\s+/);

            for (const cell of nextCells) {
              const cleanCell = cell.trim();
              if (uniqueSkus.some(s => s.toUpperCase() === cleanCell.toUpperCase()) || /^(?:HC\d+|SKU-\d+)\w*$/i.test(cleanCell)) {
                nextHasSku = true;
                break;
              }
            }

            if (!nextHasSku && (
              nextLine.includes('---') ||
              nextLine.includes('%') ||
              /portfólio|portfolio|foco|mce/i.test(nextLine)
            )) {
              hasSubline = true;
              sublineVpx = extractVpxFromSublineCells(nextCells, vpxColIdx);
            }
          }
        }

        const percentageCells: { val: string; idx: number; value: number }[] = [];
        for (let idx = skuCellIdx + 1; idx < cells.length; idx++) {
          const cellVal = cells[idx].trim();
          if (cellVal.includes('%')) {
            percentageCells.push({
              val: cellVal,
              idx,
              value: parsePercentBr(cellVal)
            });
          }
        }

        if (hasSubline) {
          vpx = sublineVpx;
        } else {
          const inlineVpx = extractVpxFromSublineCells(cells, vpxColIdx);
          if (inlineVpx > 0) {
            vpx = inlineVpx;
          } else if (hasHeaders && vpxColIdx !== -1 && vpxColIdx < cells.length) {
            vpx = parsePercentBr(cells[vpxColIdx]);
          } else if (percentageCells.length >= 2) {
            vpx = percentageCells[1].value;
          } else if (percentageCells.length === 1) {
            vpx = percentageCells[0].value;
          }
        }

        let foundTriplet = false;

        const numericCandidates: { value: number; isInt: boolean; text: string; idx: number }[] = [];
        for (let idx = skuCellIdx + 1; idx < cells.length; idx++) {
          const cellVal = cells[idx].trim();
          if (!cellVal || cellVal.includes('%') || cellVal === '•' || cellVal === '⊟' || cellVal === '⊞' || cellVal === '-' || cellVal === '—') {
            continue;
          }
          const parsedNum = parseMoneyBr(cellVal);
          if (parsedNum > 0) {
            const isInt = /^\d+$/.test(cellVal.replace(/[^\d]/g, '')) && !cellVal.includes(',') && parsedNum < 100000;
            numericCandidates.push({
              value: parsedNum,
              isInt,
              text: cellVal,
              idx
            });
          }
        }

        if (numericCandidates.length >= 3) {
          let bestCombo: { q: number; p: number; t: number; diff: number } | null = null;

          for (let qIdx = 0; qIdx < numericCandidates.length; qIdx++) {
            for (let pIdx = 0; pIdx < numericCandidates.length; pIdx++) {
              if (qIdx === pIdx) continue;
              for (let tIdx = 0; tIdx < numericCandidates.length; tIdx++) {
                if (tIdx === qIdx || tIdx === pIdx) continue;

                const Q = numericCandidates[qIdx].value;
                const P = numericCandidates[pIdx].value;
                const T = numericCandidates[tIdx].value;

                const expectedT = Q * P;
                const diff = Math.abs(expectedT - T);
                const relError = expectedT > 0 ? diff / expectedT : 1;

                if (diff < 2.0 || relError < 0.06) {
                  if (!bestCombo || diff < bestCombo.diff) {
                    bestCombo = { q: Q, p: P, t: T, diff };
                  }
                }
              }
            }
          }

          if (bestCombo) {
            qtd = Math.round(bestCombo.q);
            precoFinal = bestCombo.p;
            vlrTotal = bestCombo.t;
            foundTriplet = true;
          }
        }

        if (!foundTriplet && numericCandidates.length === 2) {
          const first = numericCandidates[0];
          const second = numericCandidates[1];
          if (first.isInt && !second.isInt) {
            qtd = Math.round(first.value);
            precoFinal = second.value;
          } else if (second.isInt && !first.isInt) {
            qtd = Math.round(second.value);
            precoFinal = first.value;
          } else {
            if (first.value < second.value) {
              qtd = Math.round(first.value);
              precoFinal = second.value;
            } else {
              qtd = Math.round(second.value);
              precoFinal = first.value;
            }
          }
          vlrTotal = qtd * precoFinal;
          foundTriplet = true;
        }

        if (!foundTriplet) {
          if (hasHeaders && codeColIdx !== -1) {
            const rawQtd = qtdColIdx !== -1 && qtdColIdx < cells.length ? cells[qtdColIdx] : '';
            const rawPrice = priceColIdx !== -1 && priceColIdx < cells.length ? cells[priceColIdx] : '';

            qtd = rawQtd ? parseInt(rawQtd.replace(/[^\d]/g, '')) || 0 : 0;
            precoFinal = rawPrice ? parseMoneyBr(rawPrice) : 0;
            vlrTotal = qtd * precoFinal;
          } else {
            const targetQtdCell = cells[skuCellIdx + 3];
            const targetTotalCell = cells[skuCellIdx + 4];
            const targetPriceCell = cells[skuCellIdx + 6];

            qtd = targetQtdCell ? parseInt(targetQtdCell.replace(/[^\d]/g, '')) || 0 : 0;
            precoFinal = targetPriceCell ? parseMoneyBr(targetPriceCell) : 0;
            vlrTotal = targetTotalCell ? parseMoneyBr(targetTotalCell) : (qtd * precoFinal);

            if (precoFinal === 0 && qtd > 0 && vlrTotal > 0) {
              precoFinal = vlrTotal / qtd;
            }
          }
        }

        if (qtd > 0 || precoFinal > 0) {
          result.items.push({
            sku,
            qtd: qtd || 1,
            precoFinal: precoFinal || 0,
            vpx: vpx || 0,
            vlrTotal: vlrTotal || (qtd * precoFinal),
            rawLine: origLine
          });
        }
        if (hasSubline) {
          i++;
        }
      }
    }
  }

  return result;
}
