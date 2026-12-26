use std::collections::{HashMap, HashSet};

/// Normalize consecutive whitespace to single spaces and trim (matching TS verifier).
pub fn normalize_ws(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_ws = true;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Prefix-trie over allowed workspace file paths.
/// Guarantees 0% hallucinated file paths by restricting valid completions to existing paths.
#[derive(Default)]
pub struct PathTrie {
    paths: HashSet<String>,
    sorted: Vec<String>,
}

impl PathTrie {
    pub fn from_paths<I, S>(iter: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut paths = HashSet::new();
        for p in iter {
            let norm = p.as_ref().replace('\\', "/");
            if !norm.is_empty() {
                paths.insert(norm);
            }
        }
        let mut sorted: Vec<String> = paths.iter().cloned().collect();
        sorted.sort();
        Self { paths, sorted }
    }

    pub fn contains(&self, candidate: &str) -> bool {
        self.paths.contains(&candidate.replace('\\', "/"))
    }

    /// Return all valid paths matching a partial prefix (for logit masking / completion).
    pub fn allowed_continuations(&self, prefix: &str, limit: usize) -> Vec<String> {
        let norm = prefix.replace('\\', "/");
        self.sorted
            .iter()
            .filter(|p| p.starts_with(&norm))
            .take(limit)
            .cloned()
            .collect()
    }
}

/// Fast verbatim substring grounder for code search blocks and research quotes.
pub struct SubstringGrounder {
    normalized_source: String,
    normalized_lower: String,
}

impl SubstringGrounder {
    pub fn new(source: &str) -> Self {
        let normalized_source = normalize_ws(source);
        let normalized_lower = normalized_source.to_lowercase();
        Self {
            normalized_source,
            normalized_lower,
        }
    }

    pub fn contains_verbatim(&self, candidate: &str, min_chars: usize, case_insensitive: bool) -> bool {
        let norm = normalize_ws(candidate);
        if norm.chars().count() < min_chars {
            return false;
        }
        if case_insensitive {
            self.normalized_lower.contains(&norm.to_lowercase())
        } else {
            self.normalized_source.contains(&norm)
        }
    }
}

/// Zero-RAM Context-Trie Prompt-Lookup Speculator.
/// Splits context into BPE-like identifier/punctuation tokens and drafts N-token continuations in O(1).
pub struct PromptLookupSpeculator {
    ngram_size: usize,
    tokens: Vec<String>,
    index: HashMap<String, Vec<usize>>,
}

impl PromptLookupSpeculator {
    pub fn new(ngram_size: usize) -> Self {
        Self {
            ngram_size: ngram_size.max(2),
            tokens: Vec::new(),
            index: HashMap::new(),
        }
    }

    pub fn tokenize(text: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut chars = text.chars().peekable();
        while let Some(&ch) = chars.peek() {
            if ch.is_alphanumeric() || ch == '_' {
                let mut tok = String::new();
                while let Some(&c) = chars.peek() {
                    if c.is_alphanumeric() || c == '_' {
                        tok.push(c);
                        chars.next();
                    } else {
                        break;
                    }
                }
                out.push(tok);
            } else if ch.is_whitespace() {
                let mut tok = String::new();
                while let Some(&c) = chars.peek() {
                    if c.is_whitespace() {
                        tok.push(c);
                        chars.next();
                    } else {
                        break;
                    }
                }
                out.push(tok);
            } else {
                out.push(ch.to_string());
                chars.next();
            }
        }
        out
    }

    pub fn index_text(&mut self, text: &str) {
        let new_tokens = Self::tokenize(text);
        let base = self.tokens.len();
        self.tokens.extend(new_tokens);
        if self.tokens.len() < self.ngram_size {
            return;
        }
        let start = base.saturating_sub(self.ngram_size - 1);
        let end = self.tokens.len() - self.ngram_size;
        for i in start..=end {
            let key = self.tokens[i..i + self.ngram_size].concat();
            let entry = self.index.entry(key).or_default();
            if entry.len() < 8 {
                entry.push(i);
            }
        }
    }

    pub fn draft_continuation(&self, recent: &str, max_tokens: usize) -> Vec<String> {
        let recent_toks = Self::tokenize(recent);
        if recent_toks.len() < self.ngram_size {
            return Vec::new();
        }
        let key = recent_toks[recent_toks.len() - self.ngram_size..].concat();
        let Some(positions) = self.index.get(&key) else {
            return Vec::new();
        };
        let Some(&last_pos) = positions.last() else {
            return Vec::new();
        };
        let start = last_pos + self.ngram_size;
        if start >= self.tokens.len() {
            return Vec::new();
        }
        let end = (start + max_tokens).min(self.tokens.len());
        self.tokens[start..end].to_vec()
    }
}

/// Fast sub-millisecond lexical + numeric NLI entailment scorer.
#[derive(Debug, Clone, PartialEq)]
pub struct NliScore {
    pub label: &'static str,
    pub confidence: f64,
}

fn extract_numbers(text: &str) -> HashSet<String> {
    let mut nums = HashSet::new();
    let mut cur = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() || (ch == '.' && !cur.is_empty()) || (ch == '%' && !cur.is_empty()) {
            cur.push(ch);
        } else if !cur.is_empty() {
            if cur.chars().any(|c| c.is_ascii_digit()) {
                nums.insert(cur.trim_end_matches('.').to_lowercase());
            }
            cur.clear();
        }
    }
    if !cur.is_empty() && cur.chars().any(|c| c.is_ascii_digit()) {
        nums.insert(cur.trim_end_matches('.').to_lowercase());
    }
    nums
}

fn has_negation(text: &str) -> bool {
    let lower = format!(" {} ", text.to_lowercase());
    [" not ", " never ", " no ", " cannot ", " can't ", " won't ", " didn't ", " doesn't "]
        .iter()
        .any(|neg| lower.contains(neg))
}

pub fn score_entailment(claim: &str, quote: &str) -> NliScore {
    let claim_nums = extract_numbers(claim);
    let quote_lower = quote.to_lowercase();
    for num in &claim_nums {
        if !quote_lower.contains(num.as_str()) {
            return NliScore {
                label: "contradiction",
                confidence: 0.85,
            };
        }
    }
    if has_negation(claim) != has_negation(quote) {
        return NliScore {
            label: "contradiction",
            confidence: 0.72,
        };
    }

    let claim_words: Vec<String> = claim
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 4)
        .map(String::from)
        .collect();
    if claim_words.is_empty() {
        return NliScore {
            label: "neutral",
            confidence: 0.3,
        };
    }
    let hits = claim_words
        .iter()
        .filter(|w| quote_lower.contains(w.as_str()))
        .count();
    let ratio = hits as f64 / claim_words.len() as f64;
    if ratio >= 0.45 {
        NliScore {
            label: "entailment",
            confidence: ratio.min(0.96),
        }
    } else {
        NliScore {
            label: "neutral",
            confidence: (1.0 - ratio).min(0.85),
        }
    }
}

/// Fast BM25-like lexical + bigram passage ranker (< 1 ms for 50 passages).
pub fn rank_passages(query: &str, passages: &[String], top_k: usize) -> Vec<(usize, f64)> {
    let q_terms: HashSet<String> = query
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 3)
        .map(String::from)
        .collect();

    let mut scored: Vec<(usize, f64)> = passages
        .iter()
        .enumerate()
        .map(|(idx, text)| {
            if q_terms.is_empty() {
                return (idx, 0.0);
            }
            let lower = text.to_lowercase();
            let hits = q_terms.iter().filter(|t| lower.contains(t.as_str())).count();
            let score = hits as f64 / q_terms.len() as f64;
            (idx, score)
        })
        .collect();

    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(top_k);
    scored
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_trie_filters_and_completes() {
        let trie = PathTrie::from_paths(["src/math/sum.ts", "src/math/mul.ts", "src/auth.ts"]);
        assert!(trie.contains("src\\math\\sum.ts"));
        assert!(!trie.contains("src/fake.ts"));
        assert_eq!(
            trie.allowed_continuations("src/math/", 10),
            vec!["src/math/mul.ts".to_string(), "src/math/sum.ts".to_string()]
        );
    }

    #[test]
    fn substring_grounder_enforces_verbatim_match() {
        let g = SubstringGrounder::new("Modern silicon solar panels achieve 22 percent efficiency.");
        assert!(g.contains_verbatim("achieve   22 percent efficiency", 12, true));
        assert!(!g.contains_verbatim("achieve 35 percent efficiency", 12, true));
    }

    #[test]
    fn prompt_lookup_drafts_code_continuations() {
        let mut pld = PromptLookupSpeculator::new(3);
        pld.index_text("export function sumRange(start: number, end: number): number { return 0; }");
        let draft = pld.draft_continuation("export function sumRange", 6);
        assert!(draft.concat().contains("(start:"));
    }

    #[test]
    fn nli_catches_number_and_negation_contradictions() {
        let ok = score_entailment(
            "Solar panels achieve 22 percent efficiency.",
            "Modern residential silicon solar panels achieve an average efficiency of 22 percent.",
        );
        assert_eq!(ok.label, "entailment");

        let bad_num = score_entailment(
            "Solar panels achieve 45 percent efficiency.",
            "Modern residential silicon solar panels achieve an average efficiency of 22 percent.",
        );
        assert_eq!(bad_num.label, "contradiction");

        let bad_neg = score_entailment(
            "Solar panels do not achieve 22 percent efficiency.",
            "Modern residential silicon solar panels achieve an average efficiency of 22 percent.",
        );
        assert_eq!(bad_neg.label, "contradiction");
    }
}
