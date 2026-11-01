    const OBSERVATION_FIRST_CHILDREN: usize = 150;

    struct DeferredObservationChildren {
        parent_id: String,
        parent_depth: usize,
        children: CFArray<AXUIElement>,
    }

    type DeferredObservationQueue = std::collections::VecDeque<DeferredObservationChildren>;

    fn observation_walk_stopped(traversal: &mut Traversal<'_>) -> bool {
        if traversal.cancelled.is_some()
            || traversal.wanted.is_some() && traversal.selected.is_some()
        {
            return true;
        }
        if traversal.rows.len() >= traversal.options.limit
            || Instant::now() >= traversal.deadline
            || traversal.budget.exhausted()
        {
            *traversal.truncated = true;
            return true;
        }
        false
    }

    fn visit(
        element: &AXUIElement,
        depth: usize,
        parent_id: Option<&str>,
        traversal: &mut Traversal<'_>,
    ) {
        let mut deferred = DeferredObservationQueue::new();
        visit_observation_node(element, depth, parent_id, traversal, &mut deferred);
        while let Some(children) = deferred.pop_front() {
            if observation_walk_stopped(traversal) {
                break;
            }
            let batch_start = traversal.rows.len();
            for child in children.children.iter().skip(OBSERVATION_FIRST_CHILDREN) {
                visit_observation_node(
                    &child,
                    children.parent_depth + 1,
                    Some(&children.parent_id),
                    traversal,
                    &mut deferred,
                );
                if observation_walk_stopped(traversal) {
                    break;
                }
            }

            // Deferred reads run after later siblings, but callers consume a preorder tree.
            // Insert the completed batch at the end of its parent's current subtree.
            let added = traversal.rows.len() - batch_start;
            if added == 0 {
                continue;
            }
            if let Some(parent) = traversal.rows[..batch_start]
                .iter()
                .position(|row| row.id == children.parent_id)
            {
                let next = traversal.rows[parent + 1..batch_start]
                    .iter()
                    .position(|row| row.depth <= children.parent_depth)
                    .map_or(batch_start, |offset| parent + 1 + offset);
                traversal.rows[next..].rotate_right(added);
            } else {
                *traversal.truncated = true;
            }
        }
    }
