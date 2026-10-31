pub(crate) fn foreground_auto_direct()->bool {
    action_contract::current().is_some_and(|(options,_)|options.foreground_auto && options.require_frontmost)
}

impl LocalEngine {
    /// Resolves retained delivery intent before idle acquisition and before the input lock.
    /// This never activates, consumes authority, or reads bundle files.
    fn resolve_contract_foreground_auto(&self,mut request:EngineRequest,control:&RequestControl)->Result<EngineRequest,EngineError> {
        let EngineRequest::ActionContract(contract)=&mut request else{return Ok(request);};
        if !contract.options.foreground_auto{return Ok(request);}
        control.check_before_dispatch()?;
        let mut wire=serde_json::to_value(&contract.request).map_err(|_|EngineError::InvalidInput("foreground delivery request cannot be encoded".into()))?;
        let method=wire["method"].as_str().unwrap_or_default();
        let operation=if method=="compatibility_action"{wire["operation"]["kind"].as_str().unwrap_or_default()}else{method};
        if matches!(operation,"press"|"set_value"|"select_text"|"insert_text"|"ax_action"|"secondary_action"|"scroll_to"|"precise_scroll"|"menu_invoke"|"observation_menu"|"system_action"){return Ok(request);}
        if !matches!(operation,"click"|"key"|"press_key"|"type_text"|"paste"|"scroll"|"drag"|"hover"|"move_pointer"|"context_menu"){return Err(EngineError::InvalidInput("foregroundAuto does not apply to this action".into()));}
        let id=wire["observationId"].as_str().ok_or_else(||EngineError::InvalidInput("foreground delivery requires an observation".into()))?;
        let stored=self.observation_store().get(id)?;
        self.require_operator(control,&stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let front=focus::frontmost_pid()==Some(stored.app.pid);
        if contract.options.require_frontmost && !front{return Err(EngineError::Remote{code:"app_not_frontmost".into(),message:"Foreground delivery requires the observed app already in front".into(),outcome:Outcome::Refused});}
        let needs_hardware=if front {native::foreground_pointer_lease_needed(&stored,&wire,control)?}else{false};
        let lease=!front || needs_hardware;
        if lease{self.foreground_policy.authorize("foreground delivery")?;}else{contract.options.require_frontmost=true;}
        let delivery=if lease{"foreground_lease"}else{"background"};
        if method=="compatibility_action"{wire["operation"]["delivery"]=serde_json::json!(delivery);}else{wire["delivery"]=serde_json::json!(delivery);}
        contract.request=Box::new(serde_json::from_value(wire).map_err(|_|EngineError::InvalidInput("foreground delivery does not apply to these fields".into()))?);
        Ok(request)
    }
}
