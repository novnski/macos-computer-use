impl ResultShape {
    pub(super) fn discard_unpublished_images(&self, blocks: &[ContentBlock]) {
        let mut pending = self.materialized.lock().expect("image materializations");
        let receipts = blocks
            .iter()
            .filter_map(receipt_token)
            .filter_map(|token| pending.remove(token))
            .collect::<Vec<_>>();
        drop(pending);
        for receipt in receipts { receipt.discard_unpublished(); }
    }
}
