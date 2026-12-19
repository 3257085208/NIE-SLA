// Append to a disposable copy of agent/src/queue.rs only.
#[cfg(test)]
mod review_cases {
    use super::*;
    #[test]
    fn review_inflight_eviction() {
        let path = env::temp_dir().join(format!("ack-{}.json",std::process::id()));
        let (tx,rx) = mpsc::channel();
        let point = |ts| SamplePoint {ts, ..Default::default()};
        let sent = (1..=900).map(point).collect();
        tx.send(QueueCommand::Append(point(901))).unwrap();
        tx.send(QueueCommand::AcknowledgeCount(900)).unwrap();
        drop(tx);
        run_queue_writer(&path,sent,900,&Mutex::new(rx));
        let result = load_sample_queue(&path).unwrap();
        let _ = fs::remove_file(path);
        assert_eq!(result.back().map(|s|s.ts),Some(901));
    }
    #[test]
    fn review_capacity() {
        let path = env::temp_dir().join(format!("capacity-{}.json",std::process::id()));
        let samples = (1..=604800).map(|ts| SamplePoint {ts, ..Default::default()}).collect();
        save_sample_queue(&path,&samples).unwrap();
        let size = fs::metadata(&path).unwrap().len();
        let _ = fs::remove_file(path);
        assert!(size <= MAX_QUEUE_LOAD_BYTES, "saved {} bytes, limit {}",size,MAX_QUEUE_LOAD_BYTES);
    }
}
