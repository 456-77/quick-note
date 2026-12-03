//! DOCX 纯文本提取（0.39.47 用户需求「agent 要支持阅读 pdf/word」）。
//!
//! 不引前端重依赖：docx 本质是 zip，正文在 `word/document.xml`。这里只做
//! 结构提取（段落换行、表格行 `|` 分隔、制表符/换行/实体解码），不保留样式。
//! 解析是纯字符串函数，单测直接喂 XML。

use std::io::{Cursor, Read};

use zip::ZipArchive;

/// 单个 docx 的字节上限（agent 读文档，50MB 外的文件先拒绝）。
pub const MAX_DOCX_BYTES: usize = 50 * 1024 * 1024;

/// 从 docx 字节提取正文。加密/损坏/不是 zip 的 `.doc` 都会给出明确错误。
pub fn extract_docx_text(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_DOCX_BYTES {
        return Err(format!(
            "文件太大（{}MB），上限 50MB",
            bytes.len() / 1024 / 1024
        ));
    }
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("不是有效的 .docx（zip 解析失败：{e}）；旧版 .doc 请先另存为 .docx"))?;
    let mut xml = String::new();
    {
        let mut file = archive
            .by_name("word/document.xml")
            .map_err(|_| "docx 里缺少 word/document.xml（文件可能损坏或加密）".to_string())?;
        file.read_to_string(&mut xml)
            .map_err(|e| format!("读取 word/document.xml 失败：{e}"))?;
    }
    let text = document_xml_to_text(&xml);
    if text.trim().is_empty() {
        return Err("没有提取到文字（文档可能是纯图片/扫描件）".to_string());
    }
    Ok(text)
}

/// 把 `word/document.xml` 转成纯文本：
/// - `w:p` → 段落换行（表格行内不换行）；
/// - `w:tr` → 行首换行、`w:tc` → ` | ` 分隔；
/// - `w:tab` → `\t`，`w:br` / `w:cr` → 换行；
/// - `w:t` 里的 XML 实体解码。
pub fn document_xml_to_text(xml: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    let mut in_text = false;
    let mut in_row = false;
    let mut cells = 0usize;
    let mut table_depth = 0usize;

    fn para_break(out: &mut String) {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
    }

    /// 表格单元格内的多段落用空格隔开（不能换行，否则一行表格被拆成多行）。
    fn cell_gap(out: &mut String) {
        if !out.is_empty() && !out.ends_with([' ', '\n', '\t']) {
            out.push(' ');
        }
    }

    while let Some(lt) = rest.find('<') {
        let before = &rest[..lt];
        if in_text {
            push_xml_text(before, &mut out);
        }
        rest = &rest[lt..];
        let Some(gt) = rest.find('>') else { break };
        let raw_tag = &rest[1..gt];
        rest = &rest[gt + 1..];
        let trimmed = raw_tag.trim();
        if trimmed.is_empty() || trimmed.starts_with('!') || trimmed.starts_with('?') {
            continue;
        }
        let closing = trimmed.starts_with('/');
        let name_part = trimmed
            .trim_start_matches('/')
            .trim_end_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or("");
        let local = name_part.rsplit(':').next().unwrap_or(name_part);
        match (local, closing) {
            ("t", false) => in_text = true,
            ("t", true) => in_text = false,
            ("tab", _) => out.push('\t'),
            ("br", _) | ("cr", _) => {
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            ("p", false) => {
                if in_row {
                    cell_gap(&mut out);
                } else {
                    para_break(&mut out);
                }
            }
            ("p", true) => {
                if in_row {
                    cell_gap(&mut out);
                } else {
                    para_break(&mut out);
                }
            }
            ("tc", false) => {
                if in_row {
                    while out.ends_with(' ') {
                        out.pop();
                    }
                    if cells > 0 {
                        out.push_str(" | ");
                    }
                    cells += 1;
                }
            }
            ("tr", false) => {
                para_break(&mut out);
                in_row = true;
                cells = 0;
            }
            ("tr", true) => {
                in_row = false;
                cells = 0;
                para_break(&mut out);
            }
            ("tbl", false) => {
                table_depth += 1;
                para_break(&mut out);
            }
            ("tbl", true) => {
                table_depth = table_depth.saturating_sub(1);
                para_break(&mut out);
            }
            _ => {}
        }
    }
    if in_text {
        push_xml_text(rest, &mut out);
    }

    let normalized = out.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = normalized.lines().map(|line| line.trim_end()).collect();
    while lines.last().map(|line| line.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    // 连续空行压成一个（docx 的空段落通常只是排版）
    let mut result: Vec<&str> = Vec::with_capacity(lines.len());
    for line in lines {
        if line.is_empty() && result.last().map(|prev| prev.is_empty()).unwrap_or(false) {
            continue;
        }
        result.push(line);
    }
    result.join("\n")
}

/// 解码 XML 文本节点里的实体（`&amp;` `&#39;` `&#x4e2d;` 等）。
fn push_xml_text(raw: &str, out: &mut String) {
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let Some(semi) = rest.find(';') else {
            out.push_str(rest);
            return;
        };
        let entity = &rest[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => None,
        }
        .or_else(|| {
            entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .and_then(char::from_u32)
        })
        .or_else(|| {
            entity
                .strip_prefix('#')
                .and_then(|dec| dec.parse::<u32>().ok())
                .and_then(char::from_u32)
        });
        if let Some(ch) = decoded {
            out.push(ch);
            rest = &rest[semi + 1..];
            continue;
        }
        // 未知实体：原样保留 `&`，继续往后找（避免死循环）
        out.push('&');
        rest = &rest[1..];
    }
    out.push_str(rest);
}

#[cfg(test)]
mod tests {
    use super::{document_xml_to_text, extract_docx_text};

    #[test]
    fn paragraphs_and_entities() {
        let xml = r#"<w:document><w:body><w:p><w:r><w:t>你好&amp;世界</w:t></w:r></w:p><w:p><w:r><w:t>第二段 &#x4e2d;文</w:t></w:r></w:p></w:body></w:document>"#;
        assert_eq!(document_xml_to_text(xml), "你好&世界\n第二段 中文");
    }

    #[test]
    fn table_rows_joined_with_pipes() {
        let xml = r#"<w:document><w:body><w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>说明</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl><w:p><w:r><w:t>表后文字</w:t></w:r></w:p></w:body></w:document>"#;
        assert_eq!(
            document_xml_to_text(xml),
            "项目 | 说明\nA | B\n表后文字"
        );
    }

    #[test]
    fn tabs_and_breaks() {
        let xml = r#"<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>"#;
        assert_eq!(document_xml_to_text(xml), "a\tb\nc");
    }

    #[test]
    fn unknown_entities_are_kept() {
        let xml = r#"<w:p><w:r><w:t>a&nbsp;b</w:t></w:r></w:p>"#;
        assert_eq!(document_xml_to_text(xml), "a&nbsp;b");
    }

    #[test]
    fn reads_docx_zip() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let mut buffer = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut buffer);
            writer
                .start_file("word/document.xml", SimpleFileOptions::default())
                .unwrap();
            writer
                .write_all(
                    r#"<w:document><w:body><w:p><w:r><w:t>来自 zip 的正文</w:t></w:r></w:p></w:body></w:document>"#
                        .as_bytes(),
                )
                .unwrap();
            writer.finish().unwrap();
        }
        let bytes = buffer.into_inner();
        assert_eq!(extract_docx_text(&bytes).unwrap(), "来自 zip 的正文");
    }

    #[test]
    fn rejects_non_zip() {
        assert!(extract_docx_text(b"not a zip").is_err());
    }
}
