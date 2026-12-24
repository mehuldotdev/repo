/**
 * Shared filter enforcing that automated & queued outreach targets ONLY
 * intern/trainee-level openings within software engineering, AI/ML, full-stack,
 * backend, frontend, mobile, QA/testing, DevOps/cloud, and data domains.
 */

export const OUTREACH_ELIGIBLE_ROLE_TYPES = [
  "internship",
  "ai_ml",
  "backend",
  "fullstack",
  "frontend",
  "swe",
  "fresher",
] as const;

const AGGREGATOR_OR_FOREIGN_NOISE_RE =
  /\bhiring\s*\(\s*\d+\s*jobs?\b|^hiring\b.*\bjobs?\b|^paid\s+internships?$|développeur|^stage\s*-/i;

const INTERN_LEVEL_RE =
  /\b(intern|internship|interns|trainee|apprentice|apprenticeship|co\s*op|wintern)\b/i;

const STRICT_SENIOR_RE =
  /\b(senior|sr|staff|principal|lead|manager|director|vp|avp|head\s+of|architect|(?:engineer|developer)\s*(?:ii|iii|iv|ll|lll|2|3|4)|sde\s*(?:ii|iii|ll|lll|2|3)|l[23]|level\s*[234])\b/i;

const EXPERIENCED_TITLE_RE =
  /\b(executive|specialist|consultant|officer|l1)\b/i;

const NON_SOFTWARE_DOMAIN_RE =
  /\b(sales|b2b\s+sales|business\s+development|bde|bda|telecaller|telecalling|inside\s+sales|lead\s+engagement|lead\s+generation|marketing|social\s+media|seo|sem|growth\s+marketing|growth\s+strategist|digital\s+marketing|affiliate|campus\s+ambassador|brand|public\s+relations|partnerships|account\s+executive|customer\s+success|customer\s+support|service\s+desk|tech\s+support|technical\s+support|it\s+support|helpdesk|content\s+writ\w*|content\s+creat\w*|content\s+develop\w*|copywrit\w*|video\s+edit\w*|video\s+creat\w*|ai\s+video|ai\s+stylist|stylist|filmmak\w*|graphic\s+design\w*|fashion|packaging|illustrator|animator|creative\s+content|mechanical|automobile|automotive|civil|structural|structures|electrical|electronics|vlsi|embedded|bms|battery|pcb|hardware|power\s+greenfield|greenfield|modernization|chemical|biotech\w*|pharma\w*|medical|clinical|cad|autocad|solidworks|hvac|manufacturing|supply\s+chain|logistics|procurement|finance|accounting|audit|tax|legal|law|hr|human\s+resources|learning\s+(?:and|&)\s+development|recruit\w*|talent\s+acquisition|teacher|tutor|instructor|educator|real\s+estate|hospitality|credit\s+risk|non\s+voice|voice\s+process|bpo|data\s+entry|back\s+office|backend\s+ops|data\s+collection|lens\s+creator|gtm\s+engineer\w*)\b/i;

const PURE_DESIGN_RE =
  /\b(ui\s*ux|ux\s*ui|ux|ui|product\s+design\w*|visual\s+design\w*|figma|multidisciplinary\s+design\w*|creative\s+experience\s+design\w*)\b/i;

const CORE_DEV_FOR_DESIGN_RE =
  /\b(frontend|front\s*end|react|next|angular|vue|developer|engineer|software|code|coding|web\s+dev\w*|full\s*stack|fullstack)\b/i;

const SOFTWARE_DOMAIN_TOKEN_RE =
  /\b(software|sde|swe|developer|development|programming|coder|coding|backend|back\s*end|frontend|front\s*end|full\s*stack|fullstack|web\s+dev\w*|web\s+engineering|app\s+dev\w*|mobile|android|ios|flutter|react\s+native|react|next\s*js|node\s*js|angular|vue|typescript|javascript|python|java|golang|rust|c\+\+|c#|dotnet|\.net|php|laravel|ruby|rails|django|flask|fastapi|spring|nestjs|express|mern|mean|ai|aiml|ai\s+ml|artificial\s+intelligence|machine\s+learning|deep\s+learning|genai|gen\s*ai|generative\s+ai|llm|nlp|natural\s+language|computer\s+vision|rag|agentic|prompt\s+engineer\w*|data\s+scien\w*|data\s+analy\w*|data\s+engineer\w*|data\s+ops|mlops|analytics\s+engineer\w*|ai\s+native\s+analytics|business\s+intelligence|power\s*bi|tableau|sql|database|dba|etl|big\s+data|qa|quality\s+assurance|sdet|software\s+test\w*|automation\s+test\w*|manual\s+test\w*|product\s+test\w*|application\s+test\w*|testing|devops|devsecops|cloud|aws|azure|gcp|kubernetes|docker|sre|site\s+reliability|platform\s+engineer\w*|cyber\s*security|infosec|information\s+security|blockchain|web3|solidity|microservices|tech|technology|computer\s+science|ai\s+automation)\b/i;

const SOFTWARE_SPECIFIC_QA_RE =
  /\b(software|web|app|application|api|automation|sdet|playwright|selenium|cypress)\b/i;

function isSoftwareRoleCore(
  rawTitle: string,
  companyName: string | null | undefined,
  requireInternLevel: boolean
): boolean {
  const trimmed = rawTitle.trim();
  if (trimmed.length < 4) return false;
  if (AGGREGATOR_OR_FOREIGN_NOISE_RE.test(trimmed)) return false;

  const normalized = trimmed
    .replace(/[_\-/\(\)\[\]\+,\.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (STRICT_SENIOR_RE.test(normalized)) return false;
  const hasInternToken = INTERN_LEVEL_RE.test(normalized);
  if (requireInternLevel && !hasInternToken) return false;
  if (!hasInternToken && EXPERIENCED_TITLE_RE.test(normalized)) return false;
  if (NON_SOFTWARE_DOMAIN_RE.test(normalized)) return false;

  if (PURE_DESIGN_RE.test(normalized) && !CORE_DEV_FOR_DESIGN_RE.test(normalized)) {
    return false;
  }

  // Exclude pharmaceutical/manufacturing QA roles masquerading as QA interns.
  if (
    companyName &&
    /\bpharma(?:ceutical)?s?\b/i.test(companyName) &&
    /\b(qa|quality)\b/i.test(normalized) &&
    !SOFTWARE_SPECIFIC_QA_RE.test(normalized)
  ) {
    return false;
  }

  return SOFTWARE_DOMAIN_TOKEN_RE.test(normalized);
}

export function isStrictSoftwareInternRole(
  rawTitle: string,
  companyName?: string | null
): boolean {
  return isSoftwareRoleCore(rawTitle, companyName, true);
}

const BIG_MNC_COMPANY_RE =
  /\b(microsoft|google|amazon|meta|apple|netflix|ibm|oracle|accenture|capgemini|tcs|tata\s+consultancy|infosys|wipro|hcl|cognizant|deloitte|ey|ernst\s*&\s*young|pwc|kpmg|cisco|adobe|salesforce|sap|siemens|bosch|ericsson|nokia|qualcomm|intel|nvidia|amd|paypal|uber|airbnb|goldman\s+sachs|jpmorgan|jp\s+morgan|morgan\s+stanley|bank\s+of\s+america|citibank|barclays|hsbc|mastercard|visa|american\s+express|amex|blackrock|mckinsey|bcg|bain|walmart|agoda|booking\.com|expedia|united\s+airlines|macquarie|ntt\s+data|tech\s+mahindra|ltimindtree|dxc|genpact|exl|wns|s&p\s+global|thomson\s+reuters|sony|samsung|lg\s+electronics|dell|hewlett|hpe|vmware|servicenow|workday|atlassian|snowflake|databricks|mongodb|cloudflare|shopify|dropbox|zoom|spotify|bytedance|reliance|airtel|hdfc|icici|axis\s+bank|kotak|infineon|stryker|marriott|boeing|honeywell|schneider|philips|mercedes|bmw|ford|toyota|honda|hyundai|maruti\s+suzuki|carelon|publicis|optum|unitedhealth|verizon|at&t|comcast|fidelity|wells\s+fargo|bny|natwest|ubs|credit\s+suisse|deutsche\s+bank|standard\s+chartered|jio|bajaj|birlasoft|mphasis|persistent|coforge|hexaware|globallogic|epam|thoughtworks|nagarro|fractal|mu\s+sigma|zs\s+associates|gartner|forrester|rockwell\s+automation|ust\s+global)\b/i;

export function isBigMncCompany(companyName?: string | null): boolean {
  if (!companyName) return false;
  const trimmed = companyName.trim();
  if (/^ust$/i.test(trimmed)) return true;
  return BIG_MNC_COMPANY_RE.test(trimmed);
}

/**
 * Matches non-senior software/AI/ML/full-stack/DevOps/QA roles (both intern
 * and entry-level) when strict intern-only postings are exhausted.
 */
export function isEntryLevelOrInternSoftwareRole(
  rawTitle: string,
  companyName?: string | null
): boolean {
  return isSoftwareRoleCore(rawTitle, companyName, false);
}
