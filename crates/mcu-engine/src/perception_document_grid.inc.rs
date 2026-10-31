#[derive(Clone, Copy)]
struct DocumentSegment {
    horizontal: bool,
    position: f64,
    start: f64,
    end: f64,
    thickness: f64,
}
#[derive(Clone)]
struct DocumentWord {
    text: String,
    bounds: ElementFrame,
    line_id: String,
    confidence: f64,
}
fn doc_union(parent: &mut [usize], a: usize, b: usize) {
    let a = doc_root(parent, a);
    let b = doc_root(parent, b);
    parent[b] = a;
}
fn doc_root(parent: &mut [usize], mut index: usize) -> usize {
    while parent[index] != index {
        parent[index] = parent[parent[index]];
        index = parent[index];
    }
    index
}
fn doc_grid_segments(
    image: &CGImage,
    capture: &ScreenCapture,
    crop: ElementFrame,
    line_height: f64,
    control: &RequestControl,
) -> Result<(Vec<DocumentSegment>, bool), EngineError> {
    let area = crate::perception_state::screen_rect(
        capture.frame,
        capture.pixel_width,
        capture.pixel_height,
        crop,
    );
    let factor = (4096.0 / area.width.max(area.height)).min(1.0);
    let width = (area.width * factor).round().max(1.0) as usize;
    let height = (area.height * factor).round().max(1.0) as usize;
    let mut context = CGContext::create_bitmap_context(
        None,
        width,
        height,
        8,
        width * 4,
        &CGColorSpace::create_device_rgb(),
        core_graphics::base::kCGImageAlphaPremultipliedLast
            | core_graphics::base::kCGBitmapByteOrder32Big,
    );
    let output = CGRect::new(
        &CGPoint::new(0.0, 0.0),
        &CGSize::new(width as f64, height as f64),
    );
    context.set_rgb_fill_color(1.0, 1.0, 1.0, 1.0);
    context.fill_rect(output);
    context.draw_image(output, image);
    let pixels = context.data();
    let mut raw = Vec::new();
    let mut truncated = false;
    for horizontal in [true, false] {
        let (rows, columns) = if horizontal {
            (height, width)
        } else {
            (width, height)
        };
        let minimum = (line_height * 3.5 * factor).max(24.0) as usize;
        for row in 0..rows {
            if row % 32 == 0 {
                control.check_before_dispatch()?;
            }
            let mut start = None;
            let mut last_dark = 0usize;
            for column in 0..=columns {
                let dark = if column == columns {
                    false
                } else {
                    let (x, y) = if horizontal {
                        (column, row)
                    } else {
                        (row, column)
                    };
                    let at = (y * width + x) * 4;
                    pixels[at..at + 3].iter().all(|channel| *channel < 210)
                };
                if dark {
                    start.get_or_insert(column);
                    last_dark = column;
                }
                if !dark && (column == columns || column.saturating_sub(last_dark) > 1) {
                    if let Some(begin) = start.take() {
                        if last_dark + 1 - begin >= minimum {
                            if raw.len() >= 8192 {
                                truncated = true;
                                break;
                            }
                            raw.push(DocumentSegment {
                                horizontal,
                                position: row as f64,
                                start: begin as f64,
                                end: (last_dark + 1) as f64,
                                thickness: 1.0,
                            });
                        }
                    }
                }
            }
            if truncated {
                break;
            }
        }
        if truncated {
            break;
        }
    }
    // Consecutive scan rows of a thin border represent one segment. Filled panels and buttons
    // are rejected by thickness, rather than being mistaken for dozens of cell separators.
    let mut merged: Vec<DocumentSegment> = Vec::new();
    for segment in raw {
        if let Some(previous) = merged.iter_mut().rev().take(64).find(|previous| {
            previous.horizontal == segment.horizontal
                && segment.position - previous.position <= previous.thickness / 2.0 + 1.5
                && (previous.start - segment.start).abs() <= 2.0
                && (previous.end - segment.end).abs() <= 2.0
        }) {
            let top = previous.position - previous.thickness / 2.0;
            previous.thickness = segment.position + 0.5 - top;
            previous.position = (top + segment.position + 0.5) / 2.0;
            previous.start = previous.start.min(segment.start);
            previous.end = previous.end.max(segment.end);
        } else {
            merged.push(segment);
        }
    }
    let mut result = Vec::new();
    for segment in merged
        .into_iter()
        .filter(|segment| segment.thickness <= 4.0 * factor.max(0.5))
    {
        if result.len() >= 512 {
            truncated = true;
            break;
        }
        result.push(if segment.horizontal {
            DocumentSegment {
                horizontal: true,
                position: area.y + segment.position * area.height / height as f64,
                start: area.x + segment.start * area.width / width as f64,
                end: area.x + segment.end * area.width / width as f64,
                thickness: segment.thickness * area.height / height as f64,
            }
        } else {
            DocumentSegment {
                horizontal: false,
                position: area.x + segment.position * area.width / width as f64,
                start: area.y + segment.start * area.height / height as f64,
                end: area.y + segment.end * area.height / height as f64,
                thickness: segment.thickness * area.width / width as f64,
            }
        });
    }
    Ok((result, truncated))
}
fn doc_border(
    segments: &[DocumentSegment],
    horizontal: bool,
    position: f64,
    start: f64,
    end: f64,
) -> bool {
    let mut ranges = segments
        .iter()
        .filter(|segment| {
            segment.horizontal == horizontal
                && (segment.position - position).abs() <= 2.0
                && segment.end >= start
                && segment.start <= end
        })
        .map(|segment| (segment.start, segment.end))
        .collect::<Vec<_>>();
    ranges.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut through = start;
    for (left, right) in ranges {
        if left > through + 2.0 {
            return false;
        }
        through = through.max(right);
        if through >= end - 2.0 {
            return true;
        }
    }
    false
}
fn doc_coordinates(mut values: Vec<f64>) -> Vec<f64> {
    values.sort_by(f64::total_cmp);
    let mut result: Vec<f64> = Vec::new();
    for value in values {
        if result
            .last()
            .is_none_or(|previous| (value - previous).abs() > 2.0)
        {
            result.push(value);
        }
    }
    result
}
fn doc_tables(
    segments: &[DocumentSegment],
    words: &[DocumentWord],
) -> (
    Vec<serde_json::Value>,
    Vec<ElementFrame>,
    Vec<serde_json::Value>,
    bool,
) {
    let mut parent = (0..segments.len()).collect::<Vec<_>>();
    for (index, a) in segments.iter().enumerate() {
        for (other, b) in segments.iter().enumerate().skip(index + 1) {
            if a.horizontal != b.horizontal
                && a.position >= b.start - 2.0
                && a.position <= b.end + 2.0
                && b.position >= a.start - 2.0
                && b.position <= a.end + 2.0
            {
                doc_union(&mut parent, index, other);
            }
        }
    }
    let mut groups: BTreeMap<usize, Vec<DocumentSegment>> = BTreeMap::new();
    for (index, segment) in segments.iter().enumerate() {
        groups
            .entry(doc_root(&mut parent, index))
            .or_default()
            .push(*segment);
    }
    let mut tables = Vec::new();
    let mut table_regions = Vec::new();
    let mut ambiguities = Vec::new();
    let mut total_cells = 0;
    let mut truncated = false;
    for group in groups.values() {
        let xs = doc_coordinates(
            group
                .iter()
                .filter(|line| !line.horizontal)
                .map(|line| line.position)
                .collect(),
        );
        let ys = doc_coordinates(
            group
                .iter()
                .filter(|line| line.horizontal)
                .map(|line| line.position)
                .collect(),
        );
        if xs.len() < 3 || ys.len() < 3 {
            continue;
        }
        let bounds = ElementFrame {
            x: xs[0],
            y: ys[0],
            width: xs[xs.len() - 1] - xs[0],
            height: ys[ys.len() - 1] - ys[0],
        };
        let rows = ys.len() - 1;
        let columns = xs.len() - 1;
        if rows * columns > 1000 || tables.len() >= 20 || total_cells + rows * columns > 1000 {
            truncated = true;
            continue;
        }
        if !doc_border(group, true, bounds.y, bounds.x, bounds.x + bounds.width)
            || !doc_border(
                group,
                true,
                bounds.y + bounds.height,
                bounds.x,
                bounds.x + bounds.width,
            )
            || !doc_border(group, false, bounds.x, bounds.y, bounds.y + bounds.height)
            || !doc_border(
                group,
                false,
                bounds.x + bounds.width,
                bounds.y,
                bounds.y + bounds.height,
            )
        {
            ambiguities.push(serde_json::json!({"bounds":bounds,"reason":"incomplete_grid_outer_border","confidence":0.0}));
            continue;
        }
        let mut cells = (0..rows * columns).collect::<Vec<_>>();
        for row in 0..rows {
            for column in 0..columns {
                let index = row * columns + column;
                if column + 1 < columns
                    && !doc_border(group, false, xs[column + 1], ys[row], ys[row + 1])
                {
                    doc_union(&mut cells, index, index + 1);
                }
                if row + 1 < rows
                    && !doc_border(group, true, ys[row + 1], xs[column], xs[column + 1])
                {
                    doc_union(&mut cells, index, index + columns);
                }
            }
        }
        let mut merged: BTreeMap<usize, Vec<(usize, usize)>> = BTreeMap::new();
        for row in 0..rows {
            for column in 0..columns {
                merged
                    .entry(doc_root(&mut cells, row * columns + column))
                    .or_default()
                    .push((row, column));
            }
        }
        let mut output = Vec::new();
        let mut ambiguous = false;
        for members in merged.values() {
            let row = members.iter().map(|value| value.0).min().unwrap_or(0);
            let last_row = members.iter().map(|value| value.0).max().unwrap_or(0);
            let column = members.iter().map(|value| value.1).min().unwrap_or(0);
            let last_column = members.iter().map(|value| value.1).max().unwrap_or(0);
            if members.len() != (last_row - row + 1) * (last_column - column + 1) {
                ambiguous = true;
                break;
            }
            let area = ElementFrame {
                x: xs[column],
                y: ys[row],
                width: xs[last_column + 1] - xs[column],
                height: ys[last_row + 1] - ys[row],
            };
            let contents = words
                .iter()
                .filter(|word| doc_contains(area, word.bounds))
                .collect::<Vec<_>>();
            let ids = contents
                .iter()
                .map(|word| word.line_id.clone())
                .collect::<std::collections::BTreeSet<_>>();
            let confidence = if contents.is_empty() {
                1.0
            } else {
                contents.iter().map(|word| word.confidence).sum::<f64>() / contents.len() as f64
            };
            output.push(serde_json::json!({"row":row,"column":column,"rowSpan":last_row-row+1,"columnSpan":last_column-column+1,"text":contents.iter().map(|word|word.text.as_str()).collect::<Vec<_>>().join(" "),"bounds":area,"lineIds":ids,"confidence":confidence,"evidence":"observed_grid_borders"}));
        }
        if ambiguous {
            ambiguities.push(serde_json::json!({"bounds":bounds,"reason":"non_rectangular_or_broken_cell_grid","confidence":0.0}));
            continue;
        }
        total_cells += output.len();
        table_regions.push(bounds);
        tables.push(serde_json::json!({"bounds":bounds,"rowCount":rows,"columnCount":columns,"cells":output,"confidence":0.9,"evidence":"native_masked_image_grid_segments"}));
    }
    (tables, table_regions, ambiguities, truncated)
}
fn doc_contains(area: ElementFrame, rect: ElementFrame) -> bool {
    let x = rect.x + rect.width / 2.0;
    let y = rect.y + rect.height / 2.0;
    x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height
}
