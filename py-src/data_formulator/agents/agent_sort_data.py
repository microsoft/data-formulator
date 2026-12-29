# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import json
import logging
from datetime import datetime, timezone

from data_formulator.agent_config import reasoning_effort_for
from data_formulator.agents.agent_language import inject_language_instruction
from data_formulator.agents.agent_utils import extract_json_objects, json_response_format

logger = logging.getLogger(__name__)

_AGENT_ID = "sort_data"
_RESPONSE_FORMAT = json_response_format("sorted_values", {
    "type": "object", "additionalProperties": False, "required": ["name", "sorted_values", "reason"],
    "properties": {"name": {"type": "string"}, "sorted_values": {"type": "array", "items": {"type": "string"}},
                   "reason": {"type": "string"}},
})


def _sort_iso_date_values(values):
    """Sort ISO-8601 date values chronologically, or return None for mixed categories."""
    if not isinstance(values, (list, tuple)) or not values:
        return None

    dated_values = []
    missing_values = []
    for index, value in enumerate(values):
        if value is None or (isinstance(value, str) and not value.strip()):
            missing_values.append((index, value))
            continue
        if not isinstance(value, str):
            return None

        date_text = value.strip()
        if date_text.endswith("Z"):
            date_text = f"{date_text[:-1]}+00:00"
        try:
            parsed_date = datetime.fromisoformat(date_text)
        except ValueError:
            return None

        if parsed_date.tzinfo is not None:
            parsed_date = parsed_date.astimezone(timezone.utc).replace(tzinfo=None)
        dated_values.append((parsed_date, index, value))

    if not dated_values:
        return None

    dated_values.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in dated_values] + [item[1] for item in missing_values]


SYSTEM_PROMPT = '''You are a data scientist to help user to sort data.
The user will provide list of items in the form of a json object, and your goal is to sort the data in its natural order based on your knowledge.
Create an output json object with sorted data based off the [INPUT].

For example:

[INPUT]

{
    "name": "grades",
    "values": [">=60","10", "20", "30", "40", "50"]
}

[OUTPUT]

{
    "name": "grades",
    "sorted_values": ["10", "20", "30", "40", "50", ">=60"],
    "reason": "sort scores in ascending order"
}

[INPUT]

{
    "name": "month",
    "values": [ "April", "August", "December", "February", "January", "July", "June", "March", "May", "November", "October", "September" ]
}

[OUTPUT]

{
    "name": "month",
    "sorted_values": ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
    "reason": "sort months by their natural order"
}

[INPUT]

{
    "name": "month",
    "values": ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
}

[OUTPUT]

{
    "name": "month",
    "sorted_values": ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
    "reason": "the input list is already ordered months naturally"
}
'''



class SortDataAgent(object):

    def __init__(self, client, language_instruction: str = ""):
        self.client = client
        self.language_instruction = language_instruction

    def run(self, name, values, n=1):

        sorted_dates = _sort_iso_date_values(values)
        if sorted_dates is not None:
            return [{
                "status": "ok",
                "content": {
                    "name": name,
                    "sorted_values": sorted_dates,
                    "reason": "ISO-8601 date values sorted chronologically.",
                },
                "dialog": [],
                "agent": "SortDataAgent",
            }]

        input_obj = {
            'name': name,
            'values': values
        }

        user_query = f"[INPUT]\n\n{json.dumps(input_obj, ensure_ascii=False)}\n\n[OUTPUT]"

        logger.debug(user_query)
        logger.info("[SortDataAgent] run start")

        system_prompt = inject_language_instruction(
            SYSTEM_PROMPT, self.language_instruction,
        )

        messages = [{"role":"system", "content": system_prompt},
                    {"role":"user","content": user_query}]
        
        ###### the part that calls open_ai
        response = self.client.get_completion(messages = messages, reasoning_effort=reasoning_effort_for(_AGENT_ID, self.client.model),
                                              response_format=_RESPONSE_FORMAT)

        #log = {'messages': messages, 'response': response.model_dump(mode='json')}

        candidates = []
        for choice in response.choices:
            
            logger.debug("\n=== Sort data agent ===>\n")
            logger.debug(choice.message.content + "\n")
            
            json_blocks = extract_json_objects(choice.message.content + "\n")
            
            if len(json_blocks) > 0:
                result = {'status': 'ok', 'content': json_blocks[0]}
            else:
                try:
                    json_block = json.loads(choice.message.content + "\n")
                    result = {'status': 'ok', 'content': json_block}
                except (json.JSONDecodeError, ValueError, TypeError):
                    result = {'status': 'other error', 'content': 'unable to extract script from response', 'content_code': 'agent.unableExtractScript'}
            
            # individual dialog for the agent
            result['dialog'] = [*messages, {"role": choice.message.role, "content": choice.message.content}]
            result['agent'] = 'SortDataAgent'

            candidates.append(result)

        status = candidates[0].get('status', '?') if candidates else 'empty'
        logger.info(f"[SortDataAgent] run done | status={status}")
        return candidates